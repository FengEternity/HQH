'use strict';

const crypto = require('crypto');
const cloud = require('wx-server-sdk');
const { buildSearchBlob, searchPublished } = require('./lib/catalogSearch');
const { contentHash } = require('./lib/videoContentHash');
const { callSearchIndex } = require('./lib/requestSearchIndex');
const { loadAllPages } = require('./lib/pagedRead');
const { issueTicket } = require('./lib/ticket');
const { requireCatalogAccess } = require('./lib/adminAccess');
const {
  getAdminState,
  bootstrapAdmin,
  admitAdminByPin,
  listStaff,
  updateStaff,
  createInvite,
  claimInvite,
} = require('./lib/adminStaff');
const {
  assertVideoDraftFields,
  nextStatusAfterSave,
  publishReadyVideo,
} = require('./lib/videoPublishGate');
const { ensureCollections, runWithCollections } = require('./lib/ensureCollections');
const { attachPosterUrls, resolveMediaUrls } = require('./lib/resolveMediaUrls');
const { listHomeCatalog } = require('./lib/listHome');
const { publicVideo } = require('./lib/publicVideo');
const {
  createVideoIngestActions,
  getOptionalDocument,
} = require('./lib/videoIngestActions');
const { CLAIM_TIMEOUT_MS } = require('./lib/videoIngest');
const { jobNeedsWake, shouldWakeAfterRequeue, wakeVideoIngest } = require('./lib/wakeVideoIngest');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const videoIngestRepository = createVideoIngestRepository(db);
const videoIngestActions = createVideoIngestActions({
  repository: videoIngestRepository,
  now: Date.now,
  buildSearchBlob,
  buildContentHash: contentHash,
  nextStatusAfterSave,
});

function refreshSearchIndex(data) {
  return callSearchIndex(
    (payload) => cloud.callFunction(payload),
    data,
    process.env.ADMIN_PIN,
  );
}

const TICKET_TTL_MS = 12 * 60 * 60 * 1000;

function withCoverPosters(videos) {
  return attachPosterUrls(videos, (payload) => cloud.getTempFileURL(payload));
}

function withoutId(record) {
  const data = { ...record };
  delete data._id;
  return data;
}

function transactionRepository(transaction) {
  return {
    async getVideo(id) {
      return await getOptionalDocument(transaction.collection('videos').doc(id));
    },
    async addVideo(data) {
      const added = await transaction.collection('videos').add({ data });
      return added._id;
    },
    async updateVideo(id, data) {
      await transaction.collection('videos').doc(id).update({ data });
    },
    async removeVideo(id) {
      await transaction.collection('videos').doc(id).remove();
    },
    async addJob(data) {
      const added = await transaction.collection('video_ingest_jobs').add({ data });
      return added._id;
    },
    async getJob(id) {
      return await getOptionalDocument(
        transaction.collection('video_ingest_jobs').doc(id),
      );
    },
    async updateJob(id, data) {
      await transaction
        .collection('video_ingest_jobs')
        .doc(id)
        .update({ data: withoutId(data) });
    },
    async removeJob(id) {
      await transaction.collection('video_ingest_jobs').doc(id).remove();
    },
  };
}

function createVideoIngestRepository(database) {
  return {
    async runTransaction(callback) {
      return await database.runTransaction(async (transaction) => {
        return await callback(transactionRepository(transaction));
      });
    },
    async findClaimCandidate(now, timeoutMs) {
      const queued = await database
        .collection('video_ingest_jobs')
        .where({ phase: 'queued' })
        .orderBy('createdAt', 'asc')
        .limit(1)
        .get();
      if (queued.data.length) {
        return queued.data[0];
      }
      const expired = await database
        .collection('video_ingest_jobs')
        .where({
          phase: 'running',
          claimedAt: database.command.lte(now - timeoutMs),
        })
        .orderBy('claimedAt', 'asc')
        .limit(1)
        .get();
      return expired.data[0] || null;
    },
    async findRunningJob(videoId, mediaRevision) {
      const running = await database
        .collection('video_ingest_jobs')
        .where({ videoId, mediaRevision, phase: 'running' })
        .limit(1)
        .get();
      return running.data[0] || null;
    },
    async findJobsForVideo(videoId) {
      const jobs = await database
        .collection('video_ingest_jobs')
        .where({ videoId })
        .get();
      return jobs.data || [];
    },
    async listVideos() {
      const pageSize = 100;
      const videos = [];
      let offset = 0;
      for (;;) {
        const page = await database.collection('videos').skip(offset).limit(pageSize).get();
        const batch = page.data || [];
        videos.push(...batch);
        if (batch.length < pageSize) {
          return videos;
        }
        offset += batch.length;
      }
    },
  };
}

async function checkText(content) {
  if (process.env.SKIP_CONTENT_CHECK === '1') {
    return;
  }
  const text = String(content || '').trim();
  if (!text) {
    return;
  }
  const wxContext = cloud.getWXContext();
  const result = await cloud.openapi.security.msgSecCheck({
    openid: wxContext.OPENID,
    scene: 1,
    version: 2,
    content: text,
  });
  const suggest = result && result.result && result.result.suggest;
  if (result.errCode && result.errCode !== 0) {
    const err = new Error('内容安全校验失败');
    err.code = 'CONTENT_REJECTED';
    throw err;
  }
  if (suggest && suggest !== 'pass') {
    const err = new Error('文案未通过内容安全检测，请修改后上架');
    err.code = 'CONTENT_REJECTED';
    throw err;
  }
}

async function dispatch(event, openid) {
  const action = event && event.action;
  switch (action) {
    case 'ping':
      return { ok: true };
    case 'initDb':
      return await initDb();
    case 'adminLogin':
      return await adminLogin(event, openid);
    case 'adminMe':
      return await adminMe(openid);
    case 'adminListStaff':
      return await adminListStaff(event, openid);
    case 'adminUpdateStaff':
      return await adminUpdateStaff(event, openid);
    case 'adminCreateInvite':
      return await adminCreateInvite(event, openid);
    case 'adminClaimInvite':
      return await adminClaimInvite(event, openid);
    case 'listBrands':
      return await listBrands();
    case 'listHome':
      return await listHome();
    case 'adminListBrands':
      return await adminListBrands(event, openid);
    case 'listPublished':
      return await listPublished(event);
    case 'getVideo':
      return await getVideo(event);
    case 'search':
      return await search(event);
    case 'adminListVideos':
      return await adminListVideos(event, openid);
    case 'adminGetVideo':
      return await adminGetVideo(event, openid);
    case 'upsertBrand':
      return await upsertBrand(event, openid);
    case 'deleteBrand':
      return await deleteBrand(event, openid);
    case 'upsertProduct':
      return await upsertProduct(event, openid);
    case 'upsertSynonym':
      return await upsertSynonym(event, openid);
    case 'upsertVideo':
      return await upsertVideo(event, openid);
    case 'replacePlaybackMedia':
      return await replacePlaybackMedia(event, openid);
    case 'enqueueVideoIngest':
      return await enqueueVideoIngest(event, openid);
    case 'enqueueNoncompliantVideos':
      return await enqueueNoncompliantVideos(event, openid);
    case 'getIngestProgress':
      return await getIngestProgress(event, openid);
    case 'claimVideoIngest':
      return await claimVideoIngest(event, openid);
    case 'renewVideoIngest':
      return await renewVideoIngest(event, openid);
    case 'completeVideoIngest':
      return await completeVideoIngest(event, openid);
    case 'noteVideoIntro':
      return await noteVideoIntro(event, openid);
    case 'publishVideo':
      return await publishVideo(event, openid);
    case 'unpublishVideo':
      return await unpublishVideo(event, openid);
    case 'deleteVideo':
      return await deleteVideo(event, openid);
    case 'submitSupport':
      return await submitSupport(event);
    case 'adminListSupport':
      return await adminListSupport(event, openid);
    case 'adminReadSupport':
      return await adminReadSupport(event, openid);
    default: {
      const err = new Error('UNKNOWN_ACTION');
      err.code = 'UNKNOWN_ACTION';
      throw err;
    }
  }
}

exports.main = async (event) => {
  try {
    if (event && event.Type === 'timer') {
      return await runWithCollections(db, () => wakeIfIngestPending());
    }
    const openid = cloud.getWXContext().OPENID || '';
    const action = event && event.action;
    if (action === 'ping' || action === 'initDb') {
      return await dispatch(event, openid);
    }
    return await runWithCollections(db, () => dispatch(event, openid));
  } catch (error) {
    return {
      ok: false,
      code: error.code || 'FAIL',
      message: error.message || 'FAIL',
    };
  }
};

async function wakeIfIngestPending() {
  const now = Date.now();
  const candidate = await videoIngestRepository.findClaimCandidate(
    now,
    CLAIM_TIMEOUT_MS,
  );
  if (!jobNeedsWake(candidate, now, CLAIM_TIMEOUT_MS)) {
    return { ok: true, woke: false };
  }
  const wake = await wakeVideoIngest((options) => cloud.callContainer(options));
  return { ok: true, woke: wake.woke };
}

async function initDb() {
  const result = await ensureCollections(db);
  return { ok: true, created: result.created, existed: result.existed };
}

async function adminLogin(event, openid) {
  const pin = process.env.ADMIN_PIN;
  const now = Date.now();
  if (openid) {
    try {
      await bootstrapAdmin(db, {
        openid,
        pin: event.pin,
        expectedPin: pin,
        now,
      });
    } catch (error) {
      if (!error || error.code !== 'ALREADY_INITIALIZED') {
        throw error;
      }
      await admitAdminByPin(db, {
        openid,
        pin: event.pin,
        expectedPin: pin,
        now,
      });
    }
    return { ok: true };
  }
  if (!pin || event.pin !== pin) {
    const err = new Error('口令不正确');
    err.code = 'BAD_PIN';
    throw err;
  }
  return { ok: true, ticket: issueTicket(pin, TICKET_TTL_MS) };
}

async function adminMe(openid) {
  return { ok: true, ...(await getAdminState(db, openid)) };
}

async function adminListStaff(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const records = await listStaff(db, { openid });
  const staff = await Promise.all(
    records.map(async (record) => {
      const id = record.openid || record._id;
      let profile = null;
      try {
        const result = await db.collection('cs_profiles').doc(id).get();
        profile = result && result.data;
        if (Array.isArray(profile)) {
          profile = profile[0] || null;
        }
      } catch (error) {
        profile = null;
      }
      return {
        id,
        nickname: profile && profile.nickname ? String(profile.nickname) : '',
        role: record.role,
        enabled: Boolean(record.enabled),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        isSelf: id === openid,
      };
    }),
  );
  return { ok: true, staff };
}

async function adminUpdateStaff(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const record = await updateStaff(db, {
    openid,
    targetOpenid: event.id,
    role: event.role,
    enabled: event.enabled,
    now: Date.now(),
  });
  return { ok: true, role: record.role, enabled: record.enabled };
}

async function adminCreateInvite(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const code = crypto.randomBytes(18).toString('base64url');
  const invite = await createInvite(db, {
    openid,
    role: event.role,
    code,
    now: Date.now(),
  });
  try {
    const result = await cloud.openapi.wxacode.get({
      path: `pages/admin/join/join?invite=${code}`,
      width: 430,
    });
    return {
      ok: true,
      generated: true,
      expiresAt: invite.expiresAt,
      imageBase64: result.buffer.toString('base64'),
      contentType: 'image/jpeg',
      message: '',
    };
  } catch (error) {
    return {
      ok: true,
      generated: false,
      expiresAt: invite.expiresAt,
      imageBase64: '',
      contentType: '',
      message: '发布后才能生成小程序码',
    };
  }
}

async function adminClaimInvite(event, openid) {
  const record = await claimInvite(db, {
    openid,
    code: event.code,
    now: Date.now(),
  });
  return { ok: true, role: record.role };
}

async function listBrands() {
  const res = await db.collection('brands').orderBy('sort', 'asc').get();
  return { ok: true, brands: res.data };
}

async function listHome() {
  return listHomeCatalog({
    listBrands,
    listPublished: (event) => listPublished(event || {}),
  });
}

async function adminListBrands(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const [brandRes, videoRes] = await Promise.all([
    db.collection('brands').orderBy('sort', 'asc').get(),
    db.collection('videos').field({ brandId: true }).limit(1000).get(),
  ]);
  const counts = {};
  for (const video of videoRes.data || []) {
    const brandId = video.brandId;
    if (!brandId) {
      continue;
    }
    counts[brandId] = (counts[brandId] || 0) + 1;
  }
  const brands = (brandRes.data || []).map((brand) =>
    Object.assign({}, brand, { videoCount: counts[brand._id] || 0 }),
  );
  return { ok: true, brands };
}

async function listPublished(event) {
  const where = { status: 'published' };
  if (event.brandId) {
    where.brandId = event.brandId;
  }
  if (event.productId) {
    where.productId = event.productId;
  }
  // 列表不拉口播全文 / searchBlob，否则上传后首页会越来越慢
  const res = await db
    .collection('videos')
    .where(where)
    .orderBy('publishedAt', 'desc')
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
    })
    .limit(100)
    .get();
  let list = res.data.map(publicVideo);
  if (event.tag) {
    list = list.filter((item) => (item.tags || []).includes(event.tag));
  }
  return { ok: true, videos: await withCoverPosters(list) };
}

async function getVideo(event) {
  const snap = await db.collection('videos').doc(event.id).get();
  const doc = snap.data;
  if (!doc || doc.status !== 'published') {
    const err = new Error('NOT_FOUND');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const video = publicVideo(doc);
  // 服务端换临时链，绕过客户端「仅创建者可读写」存储权限；免费环境不必改成全员可读
  const media = await resolveMediaUrls(
    { videoFileId: video.videoFileId, coverFileId: video.coverFileId },
    (payload) => cloud.getTempFileURL(payload),
  );
  return {
    ok: true,
    video: Object.assign({}, video, {
      posterUrl: media.posterUrl || '',
    }),
    videoUrl: media.videoUrl,
  };
}

async function loadSynonyms() {
  const res = await db.collection('synonyms').limit(200).get();
  return res.data;
}

async function search(event) {
  const query = String(event.query || '').trim();
  if (!query) {
    return { ok: true, videos: [] };
  }
  const [published, synonyms] = await Promise.all([
    db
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
      })
      .limit(1000)
      .get(),
    loadSynonyms(),
  ]);
  const hits = searchPublished(published.data, query, synonyms);
  return { ok: true, videos: await withCoverPosters(hits.map(publicVideo)) };
}

async function adminListVideos(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const brandId = String(event.brandId || '').trim();
  if (!brandId) {
    const err = new Error('请选择品牌');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const res = await db
    .collection('videos')
    .where({ brandId })
    .orderBy('updatedAt', 'desc')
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
      updatedAt: true,
      ingest: true,
      media: true,
      autoIntro: true,
      humanIntro: true,
      introReview: true,
      introGate: true,
      durationSec: true,
    })
    .limit(100)
    .get();
  return { ok: true, videos: await withCoverPosters(res.data) };
}

async function adminGetVideo(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const snap = await db.collection('videos').doc(event.id).get();
  const doc = snap.data;
  if (!doc) {
    const err = new Error('NOT_FOUND');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const [video] = await withCoverPosters([doc]);
  return { ok: true, video };
}

async function upsertBrand(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const name = String(event.name || '').trim();
  if (!name) {
    const err = new Error('品牌名必填');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const data = { name };
  if (event.sort !== undefined && event.sort !== '') {
    const sort = Number(event.sort);
    data.sort = Number.isFinite(sort) ? sort : 99;
  } else if (!event.id) {
    data.sort = 99;
  }
  if (event.id) {
    const snap = await db.collection('brands').doc(event.id).get();
    if (!snap.data) {
      const err = new Error('品牌不存在');
      err.code = 'NOT_FOUND';
      throw err;
    }
    await db.collection('brands').doc(event.id).update({ data });
    if (snap.data.name !== name) {
      await syncBrandName(event.id, name, event.ticket);
    }
    return { ok: true, id: event.id };
  }
  const added = await db.collection('brands').add({ data });
  return { ok: true, id: added._id };
}

// videos 里冗余了 brandName 与 searchBlob，改名后要一并刷新，否则搜索还命中旧名
async function syncBrandName(brandId, name, ticket) {
  const { rows } = await loadAllPages((skip, pageSize) =>
    db.collection('videos').where({ brandId }).skip(skip).limit(pageSize).get().then((res) => res.data || []));
  const publishedIds = [];
  for (const doc of rows) {
    const merged = Object.assign({}, doc, { brandName: name });
    await db.collection('videos').doc(doc._id).update({
      data: {
        brandName: name,
        searchBlob: buildSearchBlob(merged),
        contentHash: contentHash(merged),
        updatedAt: Date.now(),
      },
    });
    if (doc.status === 'published') {
      publishedIds.push(doc._id);
    }
  }
  if (publishedIds.length) {
    await refreshSearchIndex({
      action: 'startIndexTask',
      ticket,
      taskType: 'brandRename',
      videoIds: publishedIds,
    });
  }
}

async function deleteBrand(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const id = String(event.id || '').trim();
  const snap = await db.collection('brands').doc(id).get();
  if (!snap.data) {
    const err = new Error('NOT_FOUND');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const counted = await db.collection('videos').where({ brandId: id }).count();
  if (counted.total > 0) {
    const err = new Error(`该品牌下还有 ${counted.total} 条视频，请先删除视频`);
    err.code = 'BRAND_NOT_EMPTY';
    throw err;
  }
  const products = await db.collection('products').where({ brandId: id }).get();
  for (const product of products.data) {
    await db.collection('products').doc(product._id).remove();
  }
  await db.collection('brands').doc(id).remove();
  return { ok: true };
}

async function upsertProduct(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const name = String(event.name || '').trim();
  const brandId = String(event.brandId || '').trim();
  if (!name || !brandId) {
    const err = new Error('型号与品牌必填');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const data = { name, brandId };
  if (event.id) {
    await db.collection('products').doc(event.id).update({ data });
    return { ok: true, id: event.id };
  }
  const added = await db.collection('products').add({ data });
  return { ok: true, id: added._id };
}

async function upsertSynonym(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const alias = String(event.alias || '').trim();
  const canonical = String(event.canonical || '').trim();
  if (!alias || !canonical) {
    const err = new Error('别名与规范名必填');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const data = { alias, canonical };
  if (event.id) {
    await db.collection('synonyms').doc(event.id).update({ data });
    return { ok: true, id: event.id };
  }
  const added = await db.collection('synonyms').add({ data });
  return { ok: true, id: added._id };
}

async function upsertVideo(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const title = String(event.title || '').trim();
  const brandId = String(event.brandId || '').trim();
  const intro = String(event.intro || '').trim();
  assertVideoDraftFields({ title, intro, brandId });
  const brandSnap = await db.collection('brands').doc(brandId).get();
  const brand = brandSnap.data;
  if (!brand) {
    const err = new Error('品牌不存在');
    err.code = 'BAD_INPUT';
    throw err;
  }
  let modelName = String(event.modelName || '').trim();
  const productId = String(event.productId || '').trim();
  if (productId) {
    const productSnap = await db.collection('products').doc(productId).get();
    if (productSnap.data) {
      modelName = productSnap.data.name;
    }
  }
  const tags = Array.isArray(event.tags)
    ? event.tags.map((tag) => String(tag).trim()).filter(Boolean)
    : String(event.tags || '')
        .split(/[,，\s]+/)
        .map((tag) => tag.trim())
        .filter(Boolean);
  const saved = await videoIngestActions.saveVideo({
    event: { ...event, intro },
    basePayload: {
      title,
      brandId,
      brandName: brand.name,
      productId,
      modelName,
      tags,
    },
  });
  if (saved.enqueued) {
    await wakeVideoIngest((options) => cloud.callContainer(options));
  }
  if (saved.status === 'published') {
    await refreshSearchIndex({
      action: 'reindexVideo',
      ticket: event.ticket,
      videoId: saved.id,
    });
  }
  return saved;
}

async function enqueueVideoIngest(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const id = String(event.id || '').trim();
  const saved = await videoIngestActions.enqueueVideo({ id });
  if (saved.enqueued) {
    await wakeVideoIngest((options) => cloud.callContainer(options));
  }
  return saved;
}

async function enqueueNoncompliantVideos(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const saved = await videoIngestActions.enqueueNoncompliantVideos();
  const now = Date.now();
  const candidate =
    saved.enqueued > 0
      ? null
      : await videoIngestRepository.findClaimCandidate(now, CLAIM_TIMEOUT_MS);
  if (!shouldWakeAfterRequeue(saved.enqueued, candidate, now, CLAIM_TIMEOUT_MS)) {
    return { ...saved, woke: false, idle: true };
  }
  const wake = await wakeVideoIngest((options) => cloud.callContainer(options));
  return { ...saved, woke: wake.woke, wakeCode: wake.code, idle: false };
}

async function getIngestProgress(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  return await videoIngestActions.getIngestProgress();
}

async function replacePlaybackMedia(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  return await videoIngestActions.replacePlaybackMedia({
    id: event.id,
    expectedVideoFileId: event.expectedVideoFileId,
    videoFileId: event.videoFileId,
    durationSec: event.durationSec,
    media: event.media,
  });
}

async function renewVideoIngest(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  return await videoIngestActions.renewVideo({
    workerId: String(event.workerId || '').trim(),
    videoId: String(event.videoId || '').trim(),
    mediaRevision: event.mediaRevision,
  });
}

async function claimVideoIngest(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const workerId = String(event.workerId || '').trim();
  return await videoIngestActions.claimVideo({ workerId });
}

async function noteVideoIntro(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const saved = await videoIngestActions.noteRunningIntro({
    videoId: String(event.videoId || '').trim(),
    mediaRevision: event.mediaRevision,
    intro: event.intro,
    introGate: event.introGate,
  });
  if (saved.status === 'published') {
    await refreshSearchIndex({
      action: 'reindexVideo',
      ticket: event.ticket,
      videoId: saved.videoId,
    });
  }
  return saved;
}

async function completeVideoIngest(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const saved = await videoIngestActions.completeVideo({
    ...event,
    videoId: String(event.videoId || '').trim(),
  });
  if (saved.status === 'published') {
    await refreshSearchIndex({
      action: 'reindexVideo',
      ticket: event.ticket,
      videoId: saved.videoId,
    });
  }
  return saved;
}

async function publishVideo(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const saved = await publishReadyVideo({
    repository: videoIngestRepository,
    id: event.id,
    checkText,
    now: Date.now,
    buildContentHash: contentHash,
  });
  await refreshSearchIndex({
    action: 'reindexVideo',
    ticket: event.ticket,
    videoId: event.id,
  });
  return saved;
}

async function unpublishVideo(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const snap = await db.collection('videos').doc(event.id).get();
  if (!snap.data) {
    const err = new Error('NOT_FOUND');
    err.code = 'NOT_FOUND';
    throw err;
  }
  await db.collection('videos').doc(event.id).update({
    data: {
      status: 'unpublished',
      updatedAt: Date.now(),
    },
  });
  await refreshSearchIndex({
    action: 'deleteChunk',
    ticket: event.ticket,
    videoId: event.id,
  });
  return { ok: true };
}

async function deleteVideo(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const doc = await videoIngestActions.deleteVideo({
    videoId: String(event.id || '').trim(),
  });
  const fileList = [doc.coverFileId, doc.videoFileId].filter(Boolean);
  if (fileList.length) {
    try {
      await cloud.deleteFile({ fileList });
    } catch (error) {
      // File may already be gone; still drop the record.
    }
  }
  await refreshSearchIndex({
    action: 'deleteChunk',
    ticket: event.ticket,
    videoId: event.id,
  });
  return { ok: true };
}

async function submitSupport(event) {
  const text = String(event.text || '').trim();
  if (!text) {
    const err = new Error('请输入内容');
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (text.length > 500) {
    const err = new Error('内容太长');
    err.code = 'BAD_INPUT';
    throw err;
  }
  await checkText(text);
  const wxContext = cloud.getWXContext();
  const added = await db.collection('support_messages').add({
    data: {
      text,
      account: String(event.account || '').trim(),
      kind: String(event.kind || 'typed'),
      status: 'unread',
      openid: wxContext.OPENID || '',
      createdAt: Date.now(),
    },
  });
  return { ok: true, id: added._id };
}

async function adminListSupport(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const res = await db.collection('support_messages').orderBy('createdAt', 'desc').limit(100).get();
  const messages = res.data || [];
  return {
    ok: true,
    messages,
    unreadCount: messages.filter((item) => item.status === 'unread').length,
  };
}

async function adminReadSupport(event, openid) {
  await requireCatalogAccess({
    db,
    openid,
    action: event.action,
    ticket: event.ticket,
    pin: process.env.ADMIN_PIN,
  });
  const snap = await db.collection('support_messages').doc(event.id).get();
  if (!snap.data) {
    const err = new Error('NOT_FOUND');
    err.code = 'NOT_FOUND';
    throw err;
  }
  await db.collection('support_messages').doc(event.id).update({
    data: { status: 'read' },
  });
  return { ok: true };
}

module.exports.publicVideo = publicVideo;

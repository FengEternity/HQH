'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');

const PAGE_SIZE = 100;
const PAGE_CAP = 200;
const COLUMNS = [
  'video_id',
  'video_title',
  'brand_name',
  'model_name',
  'tags',
  'intro',
  'transcript',
  'published_at',
  'content_hash',
  'chunk_status',
];
const OUTPUT = path.join(
  __dirname,
  '..',
  'datasets',
  'catalog',
  'published-videos.csv',
);

function missingCredentialNames(env) {
  return ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'ADMIN_PIN'].filter(
    (name) => !String(env[name] || '').trim(),
  );
}

function transcriptOf(doc) {
  const full = String((doc && doc.transcript) || '').trim();
  if (full) {
    return { text: full, source: 'transcript' };
  }
  const list = doc && doc.transcriptSegments;
  if (!Array.isArray(list) || !list.length) {
    return { text: '', source: 'none' };
  }
  const parts = [];
  for (const item of list) {
    const text = String((item && item.text) || '').trim();
    if (text) {
      parts.push(text);
    }
  }
  if (!parts.length) {
    return { text: '', source: 'none' };
  }
  return { text: parts.join('\n'), source: 'segments' };
}

function tagsOf(tags) {
  if (Array.isArray(tags)) {
    return tags
      .map((tag) => String(tag == null ? '' : tag).trim())
      .filter(Boolean)
      .join(';');
  }
  return String(tags == null ? '' : tags).trim();
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (char !== '\r') {
      cell += char;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

async function loadPublished(db) {
  const counted = await db.collection('videos').where({ status: 'published' }).count();
  const total = Number(counted && counted.total);
  if (!Number.isFinite(total) || total < 0) {
    throw new Error('count_failed');
  }
  const rows = [];
  for (let page = 0; page < PAGE_CAP; page += 1) {
    const skip = page * PAGE_SIZE;
    const loaded = await db
      .collection('videos')
      .where({ status: 'published' })
      .orderBy('_id', 'asc')
      .field({
        _id: true,
        status: true,
        title: true,
        brandName: true,
        modelName: true,
        tags: true,
        intro: true,
        transcript: true,
        transcriptSegments: true,
        publishedAt: true,
        contentHash: true,
      })
      .skip(skip)
      .limit(PAGE_SIZE)
      .get();
    const data = (loaded && loaded.data) || [];
    rows.push.apply(rows, data);
    if (data.length < PAGE_SIZE) {
      return { total, rows, capped: false };
    }
  }
  return { total, rows, capped: true };
}

async function loadAudit(app, pin) {
  const login = await app.callFunction({
    name: 'catalog',
    data: { action: 'adminLogin', pin },
  });
  const ticket = login && login.result && login.result.ticket;
  if (!ticket) {
    const code = login && login.result && login.result.code;
    return { ok: false, reason: code || 'login_failed' };
  }
  const audit = await app.callFunction({
    name: 'search',
    data: { action: 'auditIndex', ticket },
  });
  const result = audit && audit.result;
  if (!result || result.ok !== true) {
    return { ok: false, reason: (result && result.code) || 'audit_failed' };
  }
  return {
    ok: true,
    missing: Array.isArray(result.missing) ? result.missing.map(String) : [],
    stale: Array.isArray(result.stale) ? result.stale.map(String) : [],
    published: Number(result.published),
  };
}

function assignChunkStatus(ids, audit) {
  const status = new Map();
  if (!audit.ok) {
    for (const id of ids) {
      status.set(id, 'unknown');
    }
    return { status, overlap: 0, outside: 0 };
  }
  const missing = new Set(audit.missing);
  const stale = new Set(audit.stale);
  let overlap = 0;
  const known = new Set(ids);
  let outside = 0;
  for (const id of missing) {
    if (!known.has(id)) {
      outside += 1;
    }
  }
  for (const id of stale) {
    if (!known.has(id)) {
      outside += 1;
    }
    if (missing.has(id)) {
      overlap += 1;
    }
  }
  const aligned = audit.published === ids.length;
  for (const id of ids) {
    const inMissing = missing.has(id);
    const inStale = stale.has(id);
    if (!aligned || (inMissing && inStale)) {
      status.set(id, 'unknown');
    } else if (inMissing) {
      status.set(id, 'missing');
    } else if (inStale) {
      status.set(id, 'stale');
    } else {
      status.set(id, 'ready');
    }
  }
  return { status, overlap, outside };
}

function buildRows(videos, chunkStatus) {
  return videos.map((video) => {
    const spoken = transcriptOf(video);
    return {
      video_id: String(video._id || ''),
      video_title: String(video.title || ''),
      brand_name: String(video.brandName || ''),
      model_name: String(video.modelName || ''),
      tags: tagsOf(video.tags),
      intro: String(video.intro || ''),
      transcript: spoken.text,
      published_at: video.publishedAt == null ? '' : String(video.publishedAt),
      content_hash: String(video.contentHash || ''),
      chunk_status: chunkStatus.get(String(video._id || '')) || 'unknown',
      transcript_source: spoken.source,
      status: String(video.status || ''),
    };
  });
}

function quality(rows) {
  const ids = new Set();
  let duplicateIds = 0;
  let notPublished = 0;
  const blank = {
    video_id: 0,
    video_title: 0,
    brand_name: 0,
    model_name: 0,
    tags: 0,
    intro: 0,
    published_at: 0,
    content_hash: 0,
  };
  const transcriptSource = { transcript: 0, segments: 0, none: 0 };
  const chunkStatus = { ready: 0, missing: 0, stale: 0, unknown: 0 };
  for (const row of rows) {
    if (!row.video_id || ids.has(row.video_id)) {
      duplicateIds += 1;
    }
    ids.add(row.video_id);
    if (row.status !== 'published') {
      notPublished += 1;
    }
    transcriptSource[row.transcript_source] += 1;
    chunkStatus[row.chunk_status] += 1;
    for (const key of Object.keys(blank)) {
      if (!row[key]) {
        blank[key] += 1;
      }
    }
  }
  return { duplicateIds, notPublished, blank, transcriptSource, chunkStatus };
}

function writeCsv(rows) {
  const lines = [COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(COLUMNS.map((key) => csvCell(row[key])).join(','));
  }
  const body = `\uFEFF${lines.join('\r\n')}\r\n`;
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  const temporary = `${OUTPUT}.partial`;
  fs.writeFileSync(temporary, body, 'utf8');
  const parsed = parseCsv(fs.readFileSync(temporary, 'utf8'));
  const header = parsed[0] || [];
  const sameHeader = COLUMNS.every((name, index) => header[index] === name);
  const widthOk = parsed.every((record) => record.length === COLUMNS.length);
  if (!sameHeader || !widthOk || parsed.length !== rows.length + 1) {
    fs.rmSync(temporary, { force: true });
    throw new Error('csv_roundtrip_failed');
  }
  const idIndex = COLUMNS.indexOf('video_id');
  const transcriptIndex = COLUMNS.indexOf('transcript');
  for (let index = 0; index < rows.length; index += 1) {
    const record = parsed[index + 1];
    if (record[idIndex] !== rows[index].video_id || record[transcriptIndex] !== rows[index].transcript) {
      fs.rmSync(temporary, { force: true });
      throw new Error('csv_roundtrip_failed');
    }
  }
  fs.renameSync(temporary, OUTPUT);
}

async function main() {
  const missing = missingCredentialNames(process.env);
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}`);
    process.exitCode = 1;
    return;
  }
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  let loaded;
  try {
    loaded = await loadPublished(db);
  } catch (error) {
    console.error(`读取已发布视频失败：${error && error.message ? error.message : 'read_failed'}`);
    process.exitCode = 1;
    return;
  }
  if (loaded.capped || loaded.rows.length !== loaded.total) {
    console.error(
      `分页结果不完整：数据库计数 ${loaded.total}，实际读到 ${loaded.rows.length}，未写入目录文件。`,
    );
    process.exitCode = 1;
    return;
  }
  let audit;
  try {
    audit = await loadAudit(app, String(process.env.ADMIN_PIN).trim());
  } catch (error) {
    audit = { ok: false, reason: error && error.code ? error.code : 'audit_failed' };
  }
  const ids = loaded.rows.map((video) => String(video && video._id || ''));
  const assigned = assignChunkStatus(ids, audit);
  const rows = buildRows(loaded.rows, assigned.status);
  const report = quality(rows);
  if (report.duplicateIds || report.notPublished) {
    console.error(
      `校验未通过：重复 video_id ${report.duplicateIds}，非 published ${report.notPublished}。未写入目录文件。`,
    );
    process.exitCode = 1;
    return;
  }
  writeCsv(rows);
  const summary = {
    exported: rows.length,
    databasePublished: loaded.total,
    countsMatch: rows.length === loaded.total,
    transcript: report.transcriptSource,
    chunkStatus: report.chunkStatus,
    blankFields: report.blank,
    auditOk: audit.ok === true,
    auditReason: audit.ok ? '' : audit.reason,
    auditPublished: audit.ok ? audit.published : null,
    auditOverlap: assigned.overlap,
    auditOutsideExport: assigned.outside,
    output: OUTPUT,
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error && error.message ? error.message : 'export_failed');
  process.exitCode = 1;
});

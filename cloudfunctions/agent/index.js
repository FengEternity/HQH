'use strict';

const { handleAgentEvent } = require('./lib/videoDocHandler');
const { loadVideoDoc, loadLinkedVideoProducts } = require('./lib/videoDocPorts');
const { ensureAgentCollections } = require('./lib/ensureAgentCollections');
const { exportForsetiTrace } = require('./lib/forsetiTrace');
const { createVideoDocExecutor } = require('./lib/videoDocModel');
const { handleAgentModelAction, loadPlaceModelName } = require('./lib/agentModelAction');
const { writeVideoIntro } = require('./lib/writeVideoIntro');
const { createTokenHubClient } = require('./lib/ai-runtime');
const { runVideoSearchLoop } = require('./lib/videoSearchLane');
const { composeScheme1Result, scheme1SearchRequest } = require('./lib/c1Scheme1');
const { createTraceWriter, readSearchTrace } = require('./lib/searchTrace');

const VIDEO_SEARCH_BUDGET_MS = 20000;
const VIDEO_SEARCH_MAX_CALLS = 3;
const AGENT_BUDGET_MS = 60000;

let cloudSdk;
function cloud() {
  if (!cloudSdk) {
    cloudSdk = require('wx-server-sdk');
    cloudSdk.init({ env: cloudSdk.DYNAMIC_CURRENT_ENV, timeout: 60000 });
  }
  return cloudSdk;
}

let database;
function db() {
  if (!database) database = cloud().database();
  return database;
}

function runtimeEnv() {
  const env = Object.assign({}, process.env);
  if (!String(env.TCB_ENV_ID || '').trim()) {
    try {
      const ctx = cloud().getWXContext() || {};
      if (ctx.ENV) env.TCB_ENV_ID = ctx.ENV;
    } catch { /* 本地调用没有云上下文。 */ }
  }
  return env;
}

async function checkText(content) {
  if (process.env.SKIP_CONTENT_CHECK === '1') return;
  const text = String(content || '').trim();
  if (!text) return;
  const wxContext = cloud().getWXContext();
  const result = await cloud().openapi.security.msgSecCheck({
    openid: wxContext.OPENID,
    scene: 1,
    version: 2,
    content: text,
  });
  const suggest = result && result.result && result.result.suggest;
  if ((result && result.errCode && result.errCode !== 0) || (suggest && suggest !== 'pass')) {
    const error = new Error('文案未通过内容安全检测，请修改后重发');
    error.code = 'CONTENT_REJECTED';
    throw error;
  }
}

async function exportTrace(turn) {
  const result = await exportForsetiTrace({
    publicKey: process.env.FORSETI_PUBLIC_KEY,
    secretKey: process.env.FORSETI_SECRET_KEY,
    turn,
    transport: (payload) => cloud().callContainer(payload),
  });
  if (result && result.ok === false && result.code !== 'NO_CREDENTIALS') {
    console.error('forseti export failed', result.code);
  }
}

async function findVideosViaSearch(query) {
  try {
    const res = await cloud().callFunction({ name: 'search', data: { action: 'findVideos', query } });
    return (res && res.result && res.result.cards) || [];
  } catch (error) {
    return [];
  }
}

async function handleVideoSearch(event, deps) {
  const query = String((event && event.query) || '').trim();
  if (!query) {
    return { ok: true, scene: 'video', items: [], ranking: 'empty', degrade: '' };
  }
  const ports = deps || {};
  const clock = ports.now || Date.now;
  const startedAt = clock();
  const emit = ports.emit || createTraceWriter({ db: db(), runId: event && event.runId });
  let contentRejected = false;
  try {
    await (ports.checkText || checkText)(query);
  } catch (error) {
    contentRejected = true;
  }
  await emit({ key: 'understand', label: '理解这句话', state: 'running' });
  await emit({ key: 'library', label: '检索已有讲解', state: 'running' });
  const callSearch = ports.callSearch || ((data) => cloud().callFunction({ name: 'search', data }).then((res) => (res && res.result) || { ok: false, code: 'FAIL' }));
  const searchPromise = Promise.resolve()
    .then(() => callSearch(scheme1SearchRequest(query)))
    .catch(() => ({ ok: false, code: 'FAIL' }))
    .finally(() => emit({ key: 'library', label: '检索已有讲解', state: 'done' }));
  const lanePromise = contentRejected
    ? Promise.resolve({ confirmed: false, acceptedIds: [], reason: 'CONTENT_REJECTED', cardById: {} })
    : (async () => {
      const model = ports.model || await loadPlaceModelName(db(), 'video_search', runtimeEnv());
      const client = ports.client || createTokenHubClient({ env: runtimeEnv() });
      return runVideoSearchLoop({
        chat: (input) => client.chat(input),
        model,
        query,
        findVideos: ports.findVideos || findVideosViaSearch,
        now: clock,
        budgetMs: VIDEO_SEARCH_BUDGET_MS,
        maxCalls: VIDEO_SEARCH_MAX_CALLS,
        onStep: emit,
      });
    })().catch(() => ({ confirmed: false, acceptedIds: [], reason: 'UNAVAILABLE', cardById: {} }));
  const [searchResult, lane] = await Promise.all([searchPromise, lanePromise]);
  if (!searchResult || searchResult.ok === false || !Array.isArray(searchResult.keywordLane) || !Array.isArray(searchResult.vectorLane)) {
    return { ok: false, code: 'FAIL' };
  }
  const chat = ports.c1Chat || (async (input) => {
    const client = ports.client || createTokenHubClient({ env: runtimeEnv() });
    return client.chat(input);
  });
  const result = await composeScheme1Result({
    query,
    keywordLane: searchResult.keywordLane,
    vectorLane: searchResult.vectorLane,
    recall: lane,
    contentRejected,
    chat,
    now: clock,
    startedAt,
    budgetMs: AGENT_BUDGET_MS,
  });
  if (result.degrade) {
    console.warn('videoSearch degrade', result.degrade);
  }
  const notice = contentRejected ? 'agent_unavailable' : searchResult.notice;
  if (notice) result.notice = notice;
  return result;
}

exports.handleVideoSearch = handleVideoSearch;
exports.main = async (event) => {
  try {
    const openid = cloud().getWXContext().OPENID;
    const action = event && event.action;
    if (action === 'videoSearchTrace') {
      return { ok: true, steps: await readSearchTrace(db(), event && event.runId) };
    }
    if (action === 'videoSearch') {
      return await handleVideoSearch(event);
    }
    if (action === 'writeVideoIntro') {
      return await writeVideoIntro({ db: db(), env: runtimeEnv(), event, openid });
    }
    if (action === 'agentModelConfig' || action === 'agentModelSave' || action === 'agentModelTest') {
      return await handleAgentModelAction(db(), event, {
        openid,
        env: runtimeEnv(),
        now: Date.now(),
      });
    }
    if (event && (event.action === 'videoDocSend' || event.action === 'videoDocHistory')) {
      await ensureAgentCollections(db());
    }
    return await handleAgentEvent(db(), event, {
      openid,
      now: Date.now(),
      loadVideo: (id) => loadVideoDoc(db(), id),
      loadLinkedProducts: (id) => loadLinkedVideoProducts(db(), id),
      checkContent: checkText,
      executor: createVideoDocExecutor({
        env: runtimeEnv(),
        loadModelName: () => loadPlaceModelName(db(), 'video_doc', runtimeEnv()),
      }),
      exportTrace,
    });
  } catch (error) {
    const code = error && (error.errCode || error.code);
    const detail = String((error && (error.errMsg || error.message)) || '').slice(0, 200);
    console.error('agent failed', code || '', detail);
    const suffix = code !== undefined && code !== null && String(code).length <= 40 ? ' ' + code : '';
    return { ok: false, code: 'INTERNAL', message: '请求失败' + suffix };
  }
};

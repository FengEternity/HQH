'use strict';

const crypto = require('crypto');
const { C1_SYSTEM_PROMPT, EXPECTED_SHA } = require('./c1Prompt');

const LEVELS = ['DIRECT', 'HIGH', 'PARTIAL', 'WEAK', 'UNRELATED'];
const PARAMS = {
  model: 'hy3',
  temperature: 0,
  max_tokens: null,
  thinking: { type: 'disabled' },
  response_format: 'json_schema',
};
const DISPLAY_LIMIT = 15;
const RRF_K = 60;
const C1_RESERVE_MS = 3000;
const C1_MIN_TIMEOUT_MS = 4000;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function inputSha(systemPrompt, userMessage) {
  return sha256(JSON.stringify({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
    params: PARAMS,
  }));
}

function candidatePayload(videosById, ids) {
  return ids.map((id) => {
    const video = videosById.get(id);
    if (!video) {
      throw new Error(`候选 ${id} 缺少标题和简介`);
    }
    const tags = Array.isArray(video.tags) ? video.tags.join(' ') : String(video.tags || '');
    return {
      id,
      title: String(video.title || ''),
      brand: String(video.brandName || ''),
      model: String(video.modelName || ''),
      tags,
      intro: String(video.intro || ''),
    };
  });
}

function ratingSchema(ids) {
  const level = { type: 'string', enum: LEVELS.slice() };
  const properties = {};
  ids.forEach((id) => {
    properties[id] = level;
  });
  return {
    type: 'json_schema',
    json_schema: {
      name: 'candidate_ratings',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ratings'],
        properties: {
          ratings: {
            type: 'object',
            additionalProperties: false,
            required: ids.slice(),
            properties,
          },
        },
      },
    },
  };
}

function programOrder(ids, ratings) {
  return ids.map((id, index) => ({ id, index, level: LEVELS.indexOf(ratings[id]) }))
    .sort((left, right) => left.level - right.level || left.index - right.index)
    .map((item) => item.id);
}

function acceptRatings(text, ids) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || '').trim());
  } catch (error) {
    parsed = null;
  }
  if (!parsed || Array.isArray(parsed) || parsed.ratings == null || Array.isArray(parsed.ratings)) {
    return { ok: false, code: 'FINAL_FORMAT', ratings: {} };
  }
  const rootKeys = Object.keys(parsed);
  const ratings = parsed.ratings;
  const seen = [];
  const illegal = [];
  const extra = [];
  for (const key of Object.keys(ratings)) {
    if (!ids.includes(key)) extra.push(key);
    else seen.push(key);
    if (!LEVELS.includes(ratings[key])) illegal.push(key);
  }
  const missing = ids.filter((id) => !Object.prototype.hasOwnProperty.call(ratings, id));
  const duplicate = seen.length !== new Set(seen).size;
  const ok = rootKeys.length === 1 && rootKeys[0] === 'ratings'
    && missing.length === 0
    && extra.length === 0
    && illegal.length === 0
    && !duplicate
    && Object.keys(ratings).length === ids.length;
  return {
    ok,
    code: ok ? '' : 'FINAL_FORMAT',
    ratings: ok ? ids.reduce((map, id) => Object.assign(map, { [id]: ratings[id] }), {}) : {},
  };
}

function jsonHasDuplicateKeys(text) {
  const source = String(text || '');
  let index = 0;
  function fail() {
    throw new Error('bad json');
  }
  function skip() {
    while (index < source.length && ' \t\r\n'.includes(source[index])) index += 1;
  }
  function parseString() {
    if (source[index] !== '"') fail();
    index += 1;
    let value = '';
    while (index < source.length) {
      const char = source[index];
      if (char === '"') {
        index += 1;
        return value;
      }
      if (char === '\\') {
        index += 1;
        if (source[index] == null) fail();
        value += source[index];
        index += 1;
        continue;
      }
      value += char;
      index += 1;
    }
    fail();
    return value;
  }
  function parseValue() {
    skip();
    const char = source[index];
    if (char === '{') return parseObject();
    if (char === '[') return parseArray();
    if (char === '"') {
      parseString();
      return false;
    }
    if (char === '-' || (char >= '0' && char <= '9') || char === 't' || char === 'f' || char === 'n') {
      while (index < source.length && !',}] \t\r\n'.includes(source[index])) index += 1;
      return false;
    }
    fail();
    return false;
  }
  function parseArray() {
    index += 1;
    skip();
    if (source[index] === ']') {
      index += 1;
      return false;
    }
    while (true) {
      if (parseValue()) return true;
      skip();
      if (source[index] === ',') {
        index += 1;
        continue;
      }
      if (source[index] === ']') {
        index += 1;
        return false;
      }
      fail();
    }
  }
  function parseObject() {
    index += 1;
    const seen = new Set();
    skip();
    if (source[index] === '}') {
      index += 1;
      return false;
    }
    while (true) {
      skip();
      const key = parseString();
      if (seen.has(key)) return true;
      seen.add(key);
      skip();
      if (source[index] !== ':') fail();
      index += 1;
      if (parseValue()) return true;
      skip();
      if (source[index] === ',') {
        index += 1;
        continue;
      }
      if (source[index] === '}') {
        index += 1;
        return false;
      }
      fail();
    }
  }
  try {
    skip();
    return parseValue();
  } catch (error) {
    return false;
  }
}

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'string' ? part : String((part && part.text) || ''))).join('');
}

function sortedIds(ids) {
  return ids.slice().sort((left, right) => String(left).localeCompare(String(right)));
}

function uniqueIds(groups) {
  const seen = new Set();
  const ids = [];
  for (const group of groups) {
    for (const value of group || []) {
      const id = String(value || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function scheme1CandidateIds({ keywordLane, vectorLane, acceptedIds, confirmed }) {
  return uniqueIds([
    (keywordLane || []).map((item) => item && item.id),
    (vectorLane || []).map((item) => item && item.id),
    confirmed ? acceptedIds : [],
  ]);
}

function rrfOrder({ keywordLane, vectorLane, acceptedIds, confirmed }) {
  const lanes = [
    { source: 'keyword', status: 'OK', hits: laneHits(keywordLane) },
    { source: 'rag', status: 'OK', hits: laneHits(vectorLane) },
    confirmed && (acceptedIds || []).length
      ? { source: 'llm', status: 'OK', hits: (acceptedIds || []).map((id, index) => ({ video_id: String(id), rank: index + 1 })) }
      : { source: 'llm', status: 'FAILED', hits: [] },
  ];
  const byId = new Map();
  for (const lane of lanes) {
    if (!lane || lane.status === 'FAILED') continue;
    for (const hit of lane.hits) {
      if (!byId.has(hit.video_id)) byId.set(hit.video_id, { video_id: hit.video_id, score: 0 });
      byId.get(hit.video_id).score += 1 / (RRF_K + hit.rank);
    }
  }
  return Array.from(byId.values())
    .sort((left, right) => right.score - left.score || left.video_id.localeCompare(right.video_id))
    .map((row) => row.video_id);
}

function laneHits(items) {
  return (items || []).map((item, index) => ({
    video_id: String(item && item.id || ''),
    rank: index + 1,
  })).filter((hit) => hit.video_id);
}

function c1TimeoutMs(now, startedAt, budgetMs) {
  const available = budgetMs - (now() - startedAt) - C1_RESERVE_MS;
  if (!(available >= C1_MIN_TIMEOUT_MS)) return 0;
  return available;
}

async function ratePool({ chat, queryText, ids, videosById, timeoutMs }) {
  if (!ids.length) {
    return { status: 'NO_CANDIDATES', ratings: {}, order: [], input_sha256: '' };
  }
  const userMessage = JSON.stringify({ query: queryText, candidates: candidatePayload(videosById, ids) });
  const digest = inputSha(C1_SYSTEM_PROMPT, userMessage);
  let reply;
  try {
    reply = await chat({
      model: PARAMS.model,
      messages: [
        { role: 'system', content: C1_SYSTEM_PROMPT },
        { role: 'user', content: userMessage },
      ],
      temperature: PARAMS.temperature,
      thinking: PARAMS.thinking,
      response_format: ratingSchema(ids),
      timeoutMs,
      maxRetries: 0,
    });
  } catch (error) {
    return { status: 'FAILED', reason: (error && error.code) || 'UNAVAILABLE', ratings: {}, order: [], input_sha256: digest };
  }
  const text = messageText(reply && reply.message);
  if (jsonHasDuplicateKeys(text)) {
    return { status: 'FAILED', reason: 'FINAL_FORMAT', ratings: {}, order: [], input_sha256: digest };
  }
  const decision = acceptRatings(text, ids);
  if (!decision.ok) {
    return { status: 'FAILED', reason: 'FINAL_FORMAT', ratings: {}, order: [], input_sha256: digest };
  }
  return {
    status: 'OK',
    ratings: decision.ratings,
    order: programOrder(ids, decision.ratings),
    input_sha256: digest,
  };
}

module.exports = {
  C1_MIN_TIMEOUT_MS,
  C1_RESERVE_MS,
  C1_SYSTEM_PROMPT,
  DISPLAY_LIMIT,
  EXPECTED_SHA,
  PARAMS,
  acceptRatings,
  c1TimeoutMs,
  candidatePayload,
  inputSha,
  programOrder,
  ratePool,
  rrfOrder,
  scheme1CandidateIds,
  sortedIds,
};

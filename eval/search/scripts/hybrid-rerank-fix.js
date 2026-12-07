'use strict';

const crypto = require('crypto');
const {
  RERANK_SYSTEM,
  RERANK_PROMPT_VERSION,
  RERANK_PROMPT_SHA256,
  RERANK_TEMPERATURE,
  RERANK_THINKING,
  acceptRerank,
} = require('./hybrid-llm');
const { JSON_OBJECT_FORMAT, messageText, rerankSchema } = require('./hybrid-hy3-message');

function callRecord(reply, status) {
  const usage = (reply && reply.usage) || {};
  return {
    status,
    reason: (reply && reply.reason) || '',
    prompt_tokens: usage.input == null ? '' : usage.input,
    completion_tokens: usage.output == null ? '' : usage.output,
    latency_ms: reply && reply.latency_ms,
    response_model: (reply && reply.model) || '',
    finish_reason: (reply && reply.finish_reason) || '',
    constraint: (reply && reply.constraint) || '',
  };
}

function promptMeta() {
  return {
    prompt_version: RERANK_PROMPT_VERSION,
    prompt_sha256: RERANK_PROMPT_SHA256,
    system_prompt: RERANK_SYSTEM,
  };
}

function requestParams(model, format) {
  return {
    model,
    temperature: RERANK_TEMPERATURE,
    max_tokens: null,
    thinking: RERANK_THINKING,
    response_format: format,
  };
}

function responseFormatFor(format, ids) {
  if (format === 'json_schema') return rerankSchema(ids);
  if (format === 'json_object') return JSON_OBJECT_FORMAT;
  return undefined;
}

async function rerankWithConstraint({ chat, model, queryText, candidates, format }) {
  const ids = candidates.map((item) => item.id);
  const requestedFormat = format || 'prompt';
  const base = [
    { role: 'system', content: RERANK_SYSTEM },
    { role: 'user', content: JSON.stringify({ query: queryText, candidates }) },
  ];
  const calls = [];
  const started = () => process.hrtime.bigint();
  const elapsed = (mark) => Number((process.hrtime.bigint() - mark) / 1000000n);
  const once = async (messages, constraint) => {
    const params = requestParams(model, constraint);
    const mark = started();
    const reply = await chat({
      model,
      messages,
      temperature: params.temperature,
      thinking: params.thinking,
      response_format: responseFormatFor(constraint, ids),
      timeoutMs: 60000,
    });
    reply.latency_ms = elapsed(mark);
    reply.constraint = constraint;
    reply.input_sha256 = crypto.createHash('sha256').update(JSON.stringify({ messages, params })).digest('hex');
    reply.params = params;
    return reply;
  };
  let reply;
  let constraint = requestedFormat;
  try {
    reply = await once(base, constraint);
  } catch (error) {
    const code = (error && error.code) || 'UNAVAILABLE';
    if (code !== 'SCHEMA_REJECTED' || constraint === 'prompt') {
      return {
        status: 'FAILED',
        reason: code,
        json_ok: false,
        coverage: 0,
        order: [],
        constraint,
        call_count: 1,
        calls: [{
          status: 'FAILED',
          reason: code,
          prompt_tokens: '',
          completion_tokens: '',
          latency_ms: '',
          error_excerpt: (error && error.excerpt) || '',
        }],
        prompt_tokens: '',
        completion_tokens: '',
        content_excerpt: '',
        response_model: '',
        candidate_ids: ids,
        user_message: base[1].content,
        temperature: RERANK_TEMPERATURE,
        max_tokens: null,
        thinking: RERANK_THINKING,
        ...promptMeta(),
      };
    }
    calls.push({
      status: 'FAILED',
      reason: 'SCHEMA_REJECTED',
      prompt_tokens: '',
      completion_tokens: '',
      latency_ms: '',
      constraint,
      error_excerpt: (error && error.excerpt) || '',
    });
    constraint = 'prompt';
    reply = await once(base, 'prompt');
  }
  calls.push(Object.assign(callRecord(reply, 'OK'), {
    input_sha256: reply.input_sha256 || '',
    params: reply.params || requestParams(model, constraint),
    content: messageText(reply.message),
  }));
  let decision = acceptRerank(messageText(reply.message), ids);
  let repairError = '';
  if (!decision.ok) {
    try {
      const repair = await once(base.concat(
        { role: 'assistant', content: messageText(reply.message) },
        { role: 'user', content: `这个输出不合法。order 必须包含且只包含这些编号各一次：${ids.join(' ')}。不要新增、遗漏或重复。只输出 JSON 对象。` },
      ), constraint);
      calls.push(Object.assign(callRecord(repair, 'OK'), {
        input_sha256: repair.input_sha256 || '',
        params: repair.params || requestParams(model, constraint),
        content: messageText(repair.message),
      }));
      reply = repair;
      decision = acceptRerank(messageText(reply.message), ids);
    } catch (error) {
      repairError = (error && error.code) || 'UNAVAILABLE';
      calls.push({
        status: 'FAILED',
        reason: repairError,
        prompt_tokens: '',
        completion_tokens: '',
        latency_ms: '',
        constraint,
        error_excerpt: (error && error.excerpt) || '',
      });
    }
  }
  const billed = calls.filter((call) => call.reason !== 'SCHEMA_REJECTED');
  const prompt = billed.length && billed.every((call) => typeof call.prompt_tokens === 'number')
    ? billed.reduce((sum, call) => sum + call.prompt_tokens, 0) : '';
  const completion = billed.length && billed.every((call) => typeof call.completion_tokens === 'number')
    ? billed.reduce((sum, call) => sum + call.completion_tokens, 0) : '';
  return {
    status: decision.ok ? 'OK' : 'FAILED',
    reason: decision.ok ? '' : (repairError || 'FINAL_FORMAT'),
    json_ok: decision.jsonOk,
    coverage: decision.coverage,
    order: decision.ok ? decision.order : [],
    constraint,
    call_count: calls.length,
    calls,
    prompt_tokens: prompt,
    completion_tokens: completion,
    latency_ms: calls.reduce((sum, call) => sum + (Number(call.latency_ms) || 0), 0),
    content_excerpt: messageText(reply.message).slice(0, 500),
    raw_content: messageText(reply.message),
    response_model: reply.model || model,
    candidate_ids: ids,
    user_message: base[1].content,
    temperature: RERANK_TEMPERATURE,
    max_tokens: null,
    thinking: RERANK_THINKING,
    ...promptMeta(),
  };
}

module.exports = {
  rerankWithConstraint,
};

'use strict';

const { messageShape } = require('./hybrid-hy3-message');

function gatewayUrl() {
  const envId = String(process.env.TCB_ENV_ID || '').trim();
  return `https://${envId}.api.tcloudbasegateway.com/v1/ai/cloudbase/chat/completions`;
}

async function evalChat(input) {
  const payload = { model: input.model, messages: input.messages, stream: false };
  for (const name of ['tools', 'tool_choice', 'temperature', 'thinking', 'response_format']) {
    if (input[name] !== undefined) payload[name] = input[name];
  }
  let response;
  try {
    response = await fetch(gatewayUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(process.env.TCB_API_KEY || '').trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Number(input.timeoutMs) || 20000),
    });
  } catch (error) {
    const timed = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const wrapped = new Error(timed ? 'TIMEOUT' : 'UNAVAILABLE');
    wrapped.code = wrapped.message;
    throw wrapped;
  }
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (error) {
    const wrapped = new Error('BAD_RESPONSE');
    wrapped.code = 'BAD_RESPONSE';
    throw wrapped;
  }
  if (response.status === 400 && input.response_format) {
    const wrapped = new Error('SCHEMA_REJECTED');
    wrapped.code = 'SCHEMA_REJECTED';
    wrapped.excerpt = text.slice(0, 400);
    throw wrapped;
  }
  if (response.status < 200 || response.status >= 300) {
    const wrapped = new Error(response.status === 401 || response.status === 403 ? 'AUTH' : 'UNAVAILABLE');
    wrapped.code = wrapped.message;
    throw wrapped;
  }
  const choice = body && body.choices && body.choices[0];
  const message = choice && choice.message;
  if (!message) {
    const wrapped = new Error('BAD_RESPONSE');
    wrapped.code = 'BAD_RESPONSE';
    throw wrapped;
  }
  const usage = (body && body.usage) || {};
  return {
    message,
    finish_reason: choice.finish_reason || '',
    model: body.model || input.model,
    request_id: String((body && (body.id || body.request_id)) || response.headers.get('x-request-id') || ''),
    usage: {
      input: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
      output: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null,
    },
    shape: messageShape({ message, finish_reason: choice.finish_reason }),
  };
}

async function probeCompletion({ name, model, messages, payload, maxTokens }) {
  const body = Object.assign({
    model,
    messages,
    stream: false,
    temperature: 0,
    thinking: { type: 'disabled' },
    max_tokens: maxTokens || 16,
  }, payload || {});
  const mark = process.hrtime.bigint();
  let response;
  try {
    response = await fetch(gatewayUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(process.env.TCB_API_KEY || '').trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    const timed = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      name,
      accepted: false,
      http_status: 0,
      error_excerpt: timed ? 'TIMEOUT' : 'UNAVAILABLE',
      latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
    };
  }
  const text = await response.text();
  let usage = {};
  try {
    usage = JSON.parse(text).usage || {};
  } catch (error) {
    usage = {};
  }
  return {
    name,
    accepted: response.status >= 200 && response.status < 300,
    http_status: response.status,
    error_excerpt: response.status >= 200 && response.status < 300 ? '' : text.slice(0, 400),
    latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
    prompt_tokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : '',
    completion_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : '',
  };
}

module.exports = {
  evalChat,
  probeCompletion,
};

'use strict';

const { VIDEO_SEARCH_SYSTEM, VIDEO_SEARCH_TOOL } = require('../../../cloudfunctions/agent/lib/videoSearchLane');
const { classifyFinalArray, parseRecallIds } = require('./hybrid-llm');
const { messageText, parseHy3ToolMarkup, toolQuery } = require('./hybrid-hy3-message');

const COMPLETE = new Set(['OK_EMPTY', 'OK_NONEMPTY']);

function elapsedMs(mark) {
  return Number((process.hrtime.bigint() - mark) / 1000000n);
}

function finish(reason, extra) {
  const code = reason || '';
  const payload = Object.assign({}, extra);
  const messages = payload.messages || [];
  delete payload.messages;
  return Object.assign({
    status: 'FAILED',
    reason: code,
    json_ok: false,
    rankedBy: '',
    proposedIds: [],
    cardById: {},
    calls: [],
    tool_calls: [],
    traces: [],
    stages: [],
    nudged: false,
    protocol: { unanswered: [] },
  }, payload, {
    status: !code || COMPLETE.has(code) ? 'OK' : 'FAILED',
    reason: code,
    protocol: protocolOf(messages),
  });
}

function protocolOf(messages) {
  const unanswered = [];
  const pairs = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    const responses = [];
    for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
      const next = messages[cursor];
      if (next.role === 'assistant' || next.role === 'user') break;
      if (next.role === 'tool') responses.push(next.tool_call_id);
    }
    for (const call of message.tool_calls) {
      const answered = responses.includes(call && call.id);
      pairs.push({ tool_call_id: (call && call.id) || '', answered });
      if (!answered) unanswered.push((call && call.id) || '');
    }
  }
  return { pairs, unanswered };
}

function pushToolResult(messages, stages, call, body, stage) {
  const mark = process.hrtime.bigint();
  messages.push({
    role: 'tool',
    tool_call_id: call.id,
    content: JSON.stringify(body),
  });
  stages.push(Object.assign({}, stage, {
    phase: 'tool_result',
    tool_call_id: call.id,
    latency_ms: elapsedMs(mark),
  }));
}

async function runEvalRecall({ chat, model, query, findVideos, now, budgetMs, maxCalls }) {
  const clock = now || Date.now;
  const deadline = clock() + budgetMs;
  const calls = [];
  const cardById = {};
  const toolCalls = [];
  const traces = [];
  const stages = [];
  let nudged = false;
  const messages = [
    { role: 'system', content: VIDEO_SEARCH_SYSTEM },
    { role: 'user', content: query },
  ];
  const failed = (reason) => finish(reason, {
    calls, cardById, tool_calls: toolCalls, traces, stages, nudged, messages,
  });

  for (let turn = 0; turn < maxCalls + 4; turn += 1) {
    const remaining = deadline - clock();
    if (remaining <= 0) {
      stages.push({ phase: 'budget', turn: turn + 1, remaining_ms: remaining, outcome: 'TIMEOUT' });
      return failed('TIMEOUT');
    }
    let reply;
    const mark = process.hrtime.bigint();
    try {
      reply = await chat({
        model,
        messages,
        tools: [VIDEO_SEARCH_TOOL],
        tool_choice: calls.length >= maxCalls ? 'none' : 'auto',
        timeoutMs: remaining,
        deadline,
      });
      if (reply) reply.latency_ms = elapsedMs(mark);
    } catch (error) {
      const code = (error && error.code) || 'UNAVAILABLE';
      const reason = code === 'TIMEOUT' ? 'TIMEOUT' : code;
      stages.push({
        phase: 'model_request',
        turn: turn + 1,
        remaining_ms: remaining,
        latency_ms: elapsedMs(mark),
        outcome: reason,
      });
      traces.push({
        status: 'FAILED',
        reason,
        phase: 'model_request',
        prompt_tokens: '',
        completion_tokens: '',
        latency_ms: elapsedMs(mark),
      });
      return failed(reason);
    }
    const message = (reply && reply.message) || {};
    const content = messageText(message);
    const structured = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const markup = structured.length ? [] : parseHy3ToolMarkup(content);
    stages.push({
      phase: 'model_request',
      turn: turn + 1,
      remaining_ms: remaining,
      latency_ms: reply.latency_ms,
      outcome: 'OK',
      finish_reason: (reply && reply.finish_reason) || '',
      structured_tool_calls: structured.length,
      markup_tool_calls: markup.length,
    });
    traces.push({
      status: 'OK',
      finish_reason: (reply && reply.finish_reason) || '',
      message_keys: Object.keys(message).sort(),
      structured_tool_calls: structured.length,
      markup_tool_calls: markup.length,
      prompt_tokens: reply.usage && reply.usage.input,
      completion_tokens: reply.usage && reply.usage.output,
      latency_ms: reply.latency_ms,
      response_model: reply.model || '',
      content,
      reasoning_content: typeof message.reasoning_content === 'string' ? message.reasoning_content : '',
    });
    const executable = structured.length ? structured : markup;
    if (executable.length) {
      if (executable.some((call) => !call || !call.id)) return failed('TOOL_ERROR');
      messages.push({ role: 'assistant', content: structured.length ? content : '', tool_calls: executable });
      let toolError = false;
      let stopExecuting = false;
      for (const call of executable) {
        const toolName = toolQuery(call);
        const overBudget = calls.length >= maxCalls || stopExecuting;
        if (overBudget) {
          pushToolResult(messages, stages, call, {
            budget_exhausted: true,
            executed: false,
            cards: [],
            message: '工具调用次数已达上限，这次调用没有执行。',
          }, { turn: turn + 1, executed: false, reason: 'BUDGET_EXHAUSTED' });
          toolCalls.push({
            query: toolName,
            tool_call_id: call.id,
            executed: false,
            reason: 'BUDGET_EXHAUSTED',
            execute_ms: 0,
            returned: 0,
            cards: [],
          });
          continue;
        }
        const functionName = call.function && call.function.name;
        if (!toolName || (functionName && functionName !== 'find_videos')) {
          pushToolResult(messages, stages, call, {
            error: 'TOOL_ERROR',
            executed: false,
            cards: [],
          }, { turn: turn + 1, executed: false, reason: 'TOOL_ERROR' });
          toolCalls.push({
            query: toolName,
            tool_call_id: call.id,
            executed: false,
            reason: 'TOOL_ERROR',
            execute_ms: 0,
            returned: 0,
            cards: [],
          });
          toolError = true;
          stopExecuting = true;
          continue;
        }
        calls.push(toolName);
        let cards = [];
        const executeMark = process.hrtime.bigint();
        try {
          cards = (await findVideos(toolName)) || [];
        } catch (error) {
          const executeMs = elapsedMs(executeMark);
          stages.push({
            phase: 'tool_execute',
            turn: turn + 1,
            tool_call_id: call.id,
            query: toolName,
            latency_ms: executeMs,
            outcome: 'TOOL_ERROR',
          });
          pushToolResult(messages, stages, call, {
            error: (error && error.code) || 'TOOL_ERROR',
            executed: false,
            cards: [],
          }, { turn: turn + 1, executed: false, reason: 'TOOL_ERROR' });
          toolCalls.push({
            query: toolName,
            tool_call_id: call.id,
            executed: false,
            reason: 'TOOL_ERROR',
            execute_ms: executeMs,
            returned: 0,
            cards: [],
          });
          toolError = true;
          stopExecuting = true;
          continue;
        }
        const executeMs = elapsedMs(executeMark);
        stages.push({
          phase: 'tool_execute',
          turn: turn + 1,
          tool_call_id: call.id,
          query: toolName,
          latency_ms: executeMs,
          outcome: 'OK',
          returned: cards.length,
        });
        for (const card of cards) {
          if (card && card.id) cardById[String(card.id)] = card;
        }
        toolCalls.push({
          query: toolName,
          tool_call_id: call.id,
          executed: true,
          reason: '',
          execute_ms: executeMs,
          card_cap: 8,
          video_order: 'video_id_asc',
          returned: cards.length,
          cards: cards.map((card) => ({ id: card.id, title: card.title || '' })),
        });
        pushToolResult(messages, stages, call, { cards }, {
          turn: turn + 1,
          executed: true,
          reason: '',
        });
      }
      if (toolError) return failed('TOOL_ERROR');
      continue;
    }
    if (content.includes('<tool_call')) {
      if (!nudged) {
        nudged = true;
        messages.push({
          role: 'user',
          content: '工具调用已经结束。不要再调用工具。只输出一个 JSON 数组，元素是本次卡片中的视频 id。',
        });
        continue;
      }
      return failed('TOOL_ERROR');
    }
    const parsed = parseRecallIds(content);
    if (!parsed.jsonOk) return failed('FINAL_FORMAT');
    const decision = classifyFinalArray(parsed.order, cardById);
    return finish(decision.reason, {
      json_ok: true,
      rankedBy: decision.reason === 'OK_NONEMPTY' ? 'model' : '',
      proposedIds: parsed.order,
      acceptedIds: decision.accepted,
      calls,
      cardById,
      tool_calls: toolCalls,
      traces,
      stages,
      nudged,
      messages,
    });
  }
  return failed('LOOP_LIMIT');
}

module.exports = {
  runEvalRecall,
};

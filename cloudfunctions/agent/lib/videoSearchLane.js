'use strict';

const VIDEO_SEARCH_SYSTEM = [
  '你在为一个测量仪器讲解小程序找已上架的讲解视频。',
  '用户原句可能不是视频里的写法。你可以把原句改写成更短的词，多次调用 find_videos。',
  'find_videos 只认整句连续出现：把「怎么设置账号」收成「账号设置」才查得到。',
  '不要闲聊。找齐或次数用尽后，最后一轮只输出一个 JSON 数组，元素是你认定相关的视频 id。',
  'id 必须来自本轮 find_videos 返回的卡片，不要自己编。',
].join('\n');

const VIDEO_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'find_videos',
    description: '按短查询找已上架的讲解视频。查询会被归一化并做同义词替换，替换后的整句必须连续出现在视频文案里才命中。一次最多 8 张卡片。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '改写后的短查询，例如「账号设置」' },
      },
      required: ['query'],
    },
  },
};

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'string' ? part : String((part && part.text) || ''))).join('');
}

function parseJsonValue(text) {
  const raw = String(text || '').trim();
  const objectAt = raw.indexOf('{');
  const arrayAt = raw.indexOf('[');
  if (objectAt < 0 && arrayAt < 0) return null;
  const objectFirst = objectAt >= 0 && (arrayAt < 0 || objectAt < arrayAt);
  const start = objectFirst ? objectAt : arrayAt;
  const end = objectFirst ? raw.lastIndexOf('}') : raw.lastIndexOf(']');
  if (end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (error) {
    return null;
  }
}

function parseHy3ToolMarkup(content) {
  const text = String(content || '');
  if (!text.includes('<tool_call')) return [];
  const calls = [];
  const pattern = /<tool_call:[^>]*>([\s\S]*?)<\/tool_call:[^>]*>/g;
  let match;
  while ((match = pattern.exec(text))) {
    const block = match[1];
    const name = String(block.split(/<tool_sep:[^>]*>/)[0] || '').replace(/<[^>]+>/g, '').trim();
    const keyMatch = /<arg_key:[^>]*>([\s\S]*?)<\/arg_key:[^>]*>/.exec(block);
    const valueMatch = /<arg_value:[^>]*>([\s\S]*?)<\/arg_value:[^>]*>/.exec(block);
    const argKey = keyMatch ? keyMatch[1].trim() : '';
    const argValue = valueMatch ? valueMatch[1].trim() : '';
    if (!name || !argKey || !argValue) continue;
    calls.push({
      id: `markup-${calls.length + 1}`,
      type: 'function',
      function: { name, arguments: JSON.stringify({ [argKey]: argValue }) },
    });
  }
  return calls;
}

function confirmFinalList(text, cardById) {
  const parsed = parseJsonValue(text);
  if (!Array.isArray(parsed)) {
    return { confirmed: false, acceptedIds: [], reason: 'FINAL_FORMAT' };
  }
  const ids = parsed.map((value) => String(value || '').trim());
  if (!ids.length) {
    return { confirmed: true, acceptedIds: [], reason: 'OK_EMPTY' };
  }
  if (ids.some((id) => !id || !(cardById || {})[id])) {
    return { confirmed: false, acceptedIds: [], reason: 'INVALID_IDS' };
  }
  return { confirmed: true, acceptedIds: ids, reason: 'OK_NONEMPTY' };
}

function parseProposedIds(text) {
  const raw = String(text || '').trim();
  if (!raw) {
    return [];
  }
  const seen = new Set();
  const out = [];
  const push = (value) => {
    const id = String(value || '').trim();
    if (!id || seen.has(id)) {
      return;
    }
    seen.add(id);
    out.push(id);
  };
  const match = raw.match(/\[[\s\S]*?\]/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (Array.isArray(parsed)) {
        for (const value of parsed) {
          push(value);
        }
        return out;
      }
    } catch (error) {
      // 落回按行切分
    }
  }
  for (const part of raw.split(/[\s,，、;；]+/)) {
    push(part);
  }
  return out;
}

function cardToItem(card) {
  return {
    type: 'video',
    id: card.id,
    title: card.title || '',
    coverFileId: card.coverFileId || '',
    summary: card.summary || '',
    brandName: card.brandName || '',
    brandId: card.brandId || '',
    modelName: card.modelName || '',
    tags: Array.isArray(card.tags) ? card.tags : [],
  };
}

function mergeThreeLaneItems({ keywordItems, proposedIds, cardById, semanticOnlyItems }) {
  const seen = new Set();
  const out = [];
  const push = (item) => {
    const id = String(item && item.id);
    if (!item || seen.has(id)) {
      return;
    }
    seen.add(id);
    out.push(item);
  };
  for (const item of keywordItems || []) {
    push(item);
  }
  for (const id of proposedIds || []) {
    const card = (cardById || {})[id];
    if (card) {
      push(cardToItem(card));
    }
  }
  for (const item of semanticOnlyItems || []) {
    push(item);
  }
  return out;
}

function toolCallQuery(call) {
  try {
    const args = JSON.parse((call && call.function && call.function.arguments) || '{}');
    return String(args.query || '').trim();
  } catch (error) {
    return '';
  }
}

async function runVideoSearchLoop({ chat, model, query, findVideos, now, budgetMs, maxCalls, onStep }) {
  const startedAt = now();
  const deadline = startedAt + budgetMs;
  const calls = [];
  const cardById = {};
  let nudged = false;
  const messages = [
    { role: 'system', content: VIDEO_SEARCH_SYSTEM },
    { role: 'user', content: query },
  ];
  const report = async (step) => {
    if (typeof onStep === 'function') {
      await onStep(step);
    }
  };
  const fail = (error) => ({
    ok: false,
    error,
    proposedIds: [],
    confirmed: false,
    acceptedIds: [],
    reason: error,
    cardById,
    calls,
  });
  await report({ key: 'understand', label: '理解这句话', state: 'running' });
  for (let turn = 0; turn < maxCalls + 4; turn += 1) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      return fail('TIMEOUT');
    }
    const toolChoice = calls.length >= maxCalls ? 'none' : 'auto';
    if (toolChoice === 'none' || calls.length > 0) {
      await report({ key: 'pick', label: '挑选相关讲解', state: 'running' });
    }
    let reply;
    try {
      reply = await chat({
        model,
        messages,
        tools: [VIDEO_SEARCH_TOOL],
        tool_choice: toolChoice,
        timeoutMs: remaining,
        deadline,
      });
    } catch (error) {
      return fail((error && error.code) || 'UNAVAILABLE');
    }
    await report({ key: 'understand', label: '理解这句话', state: 'done' });
    const message = reply && reply.message;
    const content = messageText(message);
    const structured = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const markup = structured.length ? [] : parseHy3ToolMarkup(content);
    const executable = structured.length ? structured : markup;
    if (executable.length) {
      if (executable.some((call) => !call || !call.id)) return fail('TOOL_ERROR');
      messages.push({
        role: 'assistant',
        content: structured.length ? content : '',
        tool_calls: executable,
      });
    } else if (content.includes('<tool_call')) {
      if (!nudged) {
        nudged = true;
        messages.push({
          role: 'user',
          content: '工具调用已经结束。不要再调用工具。只输出一个 JSON 数组，元素是本次卡片中的视频 id。',
        });
        continue;
      }
      return fail('TOOL_ERROR');
    } else {
      const confirmation = confirmFinalList(content, cardById);
      await report({
        key: 'pick',
        label: '挑选相关讲解',
        state: 'done',
        detail: confirmation.acceptedIds.length ? `${confirmation.acceptedIds.length} 条` : '',
      });
      if (!confirmation.confirmed) return fail(confirmation.reason);
      return {
        ok: true,
        proposedIds: confirmation.acceptedIds,
        confirmed: true,
        acceptedIds: confirmation.acceptedIds,
        reason: confirmation.reason,
        cardById,
        calls,
      };
    }
    for (const call of executable) {
      if (calls.length >= maxCalls) {
        messages.push({
          role: 'tool',
          tool_call_id: call && call.id,
          content: JSON.stringify({
            budget_exhausted: true,
            executed: false,
            cards: [],
            message: '工具调用次数已达上限，这次调用没有执行。',
          }),
        });
        continue;
      }
      let cards = [];
      const toolQuery = toolCallQuery(call);
      if (toolQuery) {
        calls.push(toolQuery);
        await report({ key: `find:${toolQuery}`, label: `查找「${toolQuery}」`, state: 'running' });
        try {
          cards = (await findVideos(toolQuery)) || [];
        } catch (error) {
          cards = [];
        }
        for (const card of cards) {
          if (card && card.id) {
            cardById[String(card.id)] = card;
          }
        }
        await report({
          key: `find:${toolQuery}`,
          label: `查找「${toolQuery}」`,
          state: 'done',
          detail: cards.length ? `找到 ${cards.length} 条` : '没有对上名称',
        });
      }
      messages.push({
        role: 'tool',
        tool_call_id: call && call.id,
        content: JSON.stringify({ cards }),
      });
    }
  }
  return fail('LOOP_LIMIT');
}

module.exports = {
  VIDEO_SEARCH_SYSTEM,
  VIDEO_SEARCH_TOOL,
  mergeThreeLaneItems,
  confirmFinalList,
  parseProposedIds,
  runVideoSearchLoop,
};

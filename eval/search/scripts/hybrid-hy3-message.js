'use strict';

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'string' ? part : String((part && part.text) || ''))).join('');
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

function toolQuery(call) {
  try {
    const args = JSON.parse((call && call.function && call.function.arguments) || '{}');
    return String(args.query || '').trim();
  } catch (error) {
    return '';
  }
}

function messageShape(reply) {
  const message = (reply && reply.message) || {};
  const keys = Object.keys(message).sort();
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  return {
    finish_reason: (reply && reply.finish_reason) || '',
    message_keys: keys,
    tool_call_count: toolCalls.length,
    tool_call_ids: toolCalls.map((call) => (call && call.id) || ''),
    content_has_markup: messageText(message).includes('<tool_call'),
  };
}

function schemaEnvelope(order) {
  return {
    type: 'json_schema',
    json_schema: {
      name: 'candidate_order',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['order'],
        properties: { order },
      },
    },
  };
}

function rerankSchema(ids) {
  const order = ids.length
    ? {
      type: 'array',
      minItems: ids.length,
      maxItems: ids.length,
      items: { type: 'string', enum: ids },
    }
    : { type: 'array', minItems: 0, maxItems: 0 };
  return schemaEnvelope(order);
}

function rerankSchemaWithUniqueItems(ids) {
  const order = ids.length
    ? {
      type: 'array',
      minItems: ids.length,
      maxItems: ids.length,
      uniqueItems: true,
      items: { type: 'string', enum: ids },
    }
    : { type: 'array', minItems: 0, maxItems: 0 };
  return schemaEnvelope(order);
}

const JSON_OBJECT_FORMAT = { type: 'json_object' };

module.exports = {
  messageShape,
  messageText,
  JSON_OBJECT_FORMAT,
  parseHy3ToolMarkup,
  rerankSchema,
  rerankSchemaWithUniqueItems,
  toolQuery,
};

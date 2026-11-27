'use strict';

const { VIDEO_SEARCH_TOOL } = require('../../../cloudfunctions/agent/lib/videoSearchLane');
const { probeCompletion } = require('./hybrid-eval-chat');
const { JSON_OBJECT_FORMAT, rerankSchema, rerankSchemaWithUniqueItems } = require('./hybrid-hy3-message');

function syntheticIds(count) {
  return Array.from({ length: count }, (_, index) => `probe${String(index).padStart(2, '0')}`);
}

function chooseRerankFormat(rows) {
  const byName = Object.fromEntries((rows || []).map((row) => [row.name, row]));
  if (byName.schema_enum_23 && byName.schema_enum_23.accepted) return 'json_schema';
  if (byName.json_object && byName.json_object.accepted) return 'json_object';
  return 'prompt';
}

async function probeGateway(model) {
  const ids2 = syntheticIds(2);
  const ids23 = syntheticIds(23);
  const ask = [{ role: 'user', content: '只输出一个 JSON 对象，字段 order 是字符串数组。' }];
  const rows = [];
  rows.push(await probeCompletion({
    name: 'schema_unique_2',
    model,
    messages: ask,
    payload: { response_format: rerankSchemaWithUniqueItems(ids2) },
  }));
  rows.push(await probeCompletion({
    name: 'schema_enum_2',
    model,
    messages: ask,
    payload: { response_format: rerankSchema(ids2) },
  }));
  rows.push(await probeCompletion({
    name: 'schema_enum_23',
    model,
    messages: ask,
    payload: { response_format: rerankSchema(ids23) },
    maxTokens: 32,
  }));
  rows.push(await probeCompletion({
    name: 'json_object',
    model,
    messages: [{ role: 'user', content: '输出 JSON 对象 {"ok":true}' }],
    payload: { response_format: JSON_OBJECT_FORMAT },
  }));
  rows.push(await probeCompletion({
    name: 'parallel_tool_calls_false',
    model,
    messages: [{ role: 'user', content: '只回复 OK，不要调用工具。' }],
    payload: {
      tools: [VIDEO_SEARCH_TOOL],
      tool_choice: 'none',
      parallel_tool_calls: false,
    },
  }));
  return {
    rows,
    format: chooseRerankFormat(rows),
    parallel_sent_in_recall: false,
  };
}

module.exports = {
  chooseRerankFormat,
  probeGateway,
};

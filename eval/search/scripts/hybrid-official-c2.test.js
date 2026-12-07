'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { commitIfAbsent } = require('./hybrid-official-common');
const {
  MODEL_ID,
  acceptRanking,
  auditFixedMetadata,
  auditSavedPools,
  callWithRetry,
  loadSavedPool,
  nextRetryFile,
  selectTokenizerPython,
  rerankPool,
  requestBody,
  serializeCandidate,
  wireBody,
} = require('./hybrid-official-c2');

function pool(ids, scores) {
  return {
    query_id: 'Q900',
    query: '怎么测量',
    expected_match: 'Yes',
    metadata_source: 'test',
    candidate_ids: ids,
    candidates: ids.map((id, index) => ({
      id,
      title: `标题${index}`,
      brand: '品牌',
      model: '',
      tags: '标签',
      intro: '简介',
    })),
    scores,
  };
}

function okTransport(poolItem) {
  return async function transport(body) {
    assert.equal(body.model, MODEL_ID);
    assert.equal(body.top_n, poolItem.candidate_ids.length);
    assert.equal(body.max_chunks_per_doc, 1);
    assert.equal(body.documents.join('\n').includes(poolItem.candidate_ids[0]), false);
    return {
      status: 200,
      headers: { 'x-siliconcloud-trace-id': 'trace-1' },
      json: {
        id: 'resp-1',
        results: poolItem.candidate_ids.map((id, index) => ({
          index,
          relevance_score: poolItem.scores[index],
        })),
        meta: { tokens: { input_tokens: 12, output_tokens: 0 }, billed_units: { input_tokens: 12 } },
      },
      requestId: 'trace-1',
    };
  };
}

describe('候选文本', () => {
  it('序列化固定五个字段，不包含视频编号', () => {
    const text = serializeCandidate({ id: 'secret-id', title: '甲', brand: '', model: '', tags: ['一', '二'], intro: '说明' });
    assert.equal(text, '标题：甲\n品牌：\n型号：\n标签：一 二\n简介：说明');
    assert.equal(text.includes('secret-id'), false);
    const body = requestBody('查询', [text]);
    assert.equal(wireBody(body).documents[0], text);
    assert.equal(Object.hasOwn(wireBody(body), 'serialization'), false);
  });
});

describe('排序', () => {
  it('按分数从高到低排，分数相同保留原顺序', () => {
    const decision = acceptRanking([
      { index: 0, relevance_score: 0.2 },
      { index: 1, relevance_score: 0.5 },
      { index: 2, relevance_score: 0.5 },
    ], ['a', 'b', 'c']);
    assert.deepEqual(decision.order, ['b', 'c', 'a']);
  });

  it('拒绝重复编号、遗漏编号和非法分数', () => {
    assert.equal(acceptRanking([
      { index: 0, relevance_score: 0.2 },
      { index: 0, relevance_score: 0.4 },
    ], ['a', 'b']).reason, 'INDEX');
    assert.equal(acceptRanking([
      { index: 0, relevance_score: 0.2 },
    ], ['a', 'b']).reason, 'RESULT_COUNT');
    assert.equal(acceptRanking([
      { index: 0, relevance_score: '高' },
    ], ['a']).reason, 'SCORE');
  });
});

describe('模拟请求', () => {
  it('空候选池不调用模型', async () => {
    let calls = 0;
    const saved = await rerankPool({
      pool: pool([], []),
      transport: async () => { calls += 1; return { status: 200, json: {} }; },
      goldRows: [],
    });
    assert.equal(calls, 0);
    assert.equal(saved.status, 'NO_CANDIDATES');
    assert.equal(saved.request_count, 0);
    assert.equal(saved.list_price_cny, null);
  });

  it('单候选和 23 条候选都完整映射', async () => {
    const one = pool(['only'], [0.4]);
    const single = await rerankPool({ pool: one, transport: okTransport(one), goldRows: [] });
    assert.deepEqual(single.final_order, ['only']);
    assert.equal(single.relevance_scores[0].video_id, 'only');

    const ids = Array.from({ length: 23 }, (unused, index) => `v${String(index).padStart(2, '0')}`);
    const many = pool(ids, ids.map((id, index) => 23 - index));
    const saved = await rerankPool({ pool: many, transport: okTransport(many), goldRows: [] });
    assert.equal(saved.status, 'OK');
    assert.equal(saved.final_order.length, 23);
    assert.deepEqual(saved.final_order, ids);
    assert.equal(new Set(saved.final_order).size, 23);
  });

  it('超时再试一次，认证失败不重试', async () => {
    const item = pool(['a', 'b'], [0.1, 0.9]);
    let calls = 0;
    const slept = [];
    const recovered = await callWithRetry({
      body: requestBody(item.query, item.candidates.map(serializeCandidate)),
      sleep: async (ms) => { slept.push(ms); },
      transport: async (body) => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
        return okTransport(item)(body);
      },
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.attempts.length, 2);
    assert.deepEqual(slept, [2000]);

    let authCalls = 0;
    const auth = await callWithRetry({
      body: requestBody('查询', ['标题：甲\n品牌：\n型号：\n标签：\n简介：']),
      sleep: async () => { throw new Error('不应等待'); },
      transport: async () => {
        authCalls += 1;
        return { status: 401, json: { message: 'Invalid token' }, headers: {}, requestId: 'trace-auth' };
      },
    });
    assert.equal(auth.ok, false);
    assert.equal(auth.abort, true);
    assert.equal(authCalls, 1);
    assert.equal(auth.reason, 'HTTP_401');
  });

  it('有 Retry-After 时按该值等待，连续 503 记为失败', async () => {
    const slept = [];
    let calls = 0;
    const limited = await callWithRetry({
      body: requestBody('查询', ['标题：甲\n品牌：\n型号：\n标签：\n简介：']),
      sleep: async (ms) => { slept.push(ms); },
      transport: async () => {
        calls += 1;
        if (calls === 1) return { status: 429, headers: { 'retry-after': '1' }, json: { message: 'TPM limit reached' } };
        return {
          status: 200,
          headers: {},
          json: { id: 'ok', results: [{ index: 0, relevance_score: 0.3 }] },
          requestId: '',
        };
      },
    });
    assert.equal(limited.ok, true);
    assert.deepEqual(slept, [1000]);

    const failed = await callWithRetry({
      body: requestBody('查询', ['标题：甲\n品牌：\n型号：\n标签：\n简介：']),
      sleep: async () => {},
      transport: async () => ({ status: 503, headers: {}, json: { message: 'overloaded' } }),
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.attempts.length, 2);
    assert.equal(failed.reason, 'HTTP_503');
  });

  it('已完成的结果不会被重跑覆盖', async () => {
    const file = path.join(os.tmpdir(), `hqh-c2-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ complete: true, final_order: ['kept'] }));
    let calls = 0;
    const created = await commitIfAbsent(file, async () => {
      calls += 1;
      return { complete: true, final_order: ['new'] };
    });
    assert.equal(created, false);
    assert.equal(calls, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).final_order, ['kept']);
    fs.unlinkSync(file);
  });
});

describe('Tokenizer Python', () => {
  it('跳过 WindowsApps 别名，使用能导入 sentencepiece 的解释器', () => {
    const selected = selectTokenizerPython(
      [
        'C:\\Users\\asus\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe',
        'D:\\Anaconda3\\python.exe',
      ],
      (executable) => executable.endsWith('Anaconda3\\python.exe'),
    );
    assert.equal(selected, 'D:\\Anaconda3\\python.exe');
    assert.equal(selectTokenizerPython(
      ['C:\\Users\\asus\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe'],
      () => true,
    ), '');
  });

  it('GBK 控制台下仍按 UTF-8 计数中文', () => {
    const python = selectTokenizerPython(
      ['D:\\Anaconda3\\python.exe', 'python'],
      (executable) => spawnSync(executable, ['-c', 'import sentencepiece'], { encoding: 'utf8' }).status === 0,
    );
    assert.ok(python);
    const env = Object.assign({}, process.env, { PYTHONUTF8: '0', PYTHONIOENCODING: 'gbk' });
    const proc = spawnSync(python, [path.join(__dirname, 'hybrid-official-c2-tokens.py')], {
      input: JSON.stringify([{
        query_id: 'Q000',
        video_id: 'v',
        query: 'RTK点测量',
        document: '标题：中海达rtk点测量\n品牌：中海达\n型号：\n标签：基础测量\n简介：固定解采集。',
      }]),
      encoding: 'utf8',
      env,
    });
    assert.equal(proc.status, 0, proc.stderr);
    const counted = JSON.parse(proc.stdout);
    assert.equal(counted.pairs, 1);
    assert.ok(counted.max_tokens > 0);
    assert.ok(counted.max_tokens <= 512);
  });
});

describe('失败重试', () => {
  it('新结果写到独立文件，原始失败记录保持不变', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hqh-c2-retry-'));
    const official = path.join(root, 'Q019.json');
    const original = { complete: true, status: 'FAILED', failure_reason: 'HTTP_503', final_order: [] };
    fs.writeFileSync(official, JSON.stringify(original));
    const target = nextRetryFile('Q019', root);
    fs.writeFileSync(target, JSON.stringify({ complete: true, status: 'OK', final_order: ['kept-new'] }));
    assert.equal(path.basename(target), 'attempt-1.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(official, 'utf8')), original);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).final_order[0], 'kept-new');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('冒烟模式只请求一次', async () => {
    let calls = 0;
    const item = pool(['a'], [0.2]);
    const called = await callWithRetry({
      maxAttempts: 1,
      body: requestBody(item.query, item.candidates.map(serializeCandidate)),
      sleep: async () => { throw new Error('不应重试'); },
      transport: async () => {
        calls += 1;
        throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
      },
    });
    assert.equal(calls, 1);
    assert.equal(called.ok, false);
    assert.equal(called.reason, 'TIMEOUT');
  });
});

describe('已保存的 C1 候选池', () => {
  it('120 条查询的编号和原文都能从已保存记录恢复', () => {
    const audit = auditSavedPools();
    assert.equal(audit.query_files, 120);
    assert.equal(audit.aligned, true);
    assert.equal(audit.problems.length, 0);
    assert.equal(audit.planned_model_requests, audit.pool_sizes.nonempty);
    assert.equal(audit.length.pairs_over_published_example, 0);
    const sample = loadSavedPool(path.join(__dirname, '../datasets/120data/hybrid/official/e2e/Q001.json'));
    assert.equal(sample.ok, true);
    assert.equal(sample.query, 'RTK新建项目');
    assert.equal(sample.candidates.length, sample.candidate_ids.length);
  });

  it('66 条 fixed-b 文本与 C1 编号逐字段一致，且不采用 B 的排序', () => {
    const audit = auditFixedMetadata();
    assert.equal(audit.ok, true);
    assert.equal(audit.fixed_queries, 66);
    assert.equal(audit.mismatches.length, 0);
    assert.equal(audit.document_order, 'C1.candidate_ids');
    const { loadTables } = require('./rag-baseline');
    const q019Gold = loadTables().gold.get('Q019');
    assert.ok(Array.isArray(q019Gold));
    assert.ok(q019Gold.length > 0);
    assert.ok(q019Gold.every((row) => row.video_id && (row.final_grade === 2 || row.final_grade === 3)));
    const q019 = loadSavedPool(path.join(__dirname, '../datasets/120data/hybrid/official/e2e/Q019.json'));
    assert.equal(q019.metadata_source, 'fixed_b_same_pool_user_message');
    assert.deepEqual(q019.candidates.map((item) => item.id), q019.candidate_ids);
  });
});

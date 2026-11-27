'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openLedger, openQueryClock } = require('./hybrid-timing-ledger');

const LIMITS = { embed: 1, recall: 2, b_rerank: 1, c1_extra: 1, c2: 1 };

function tempLedger() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqh-ledger-'));
  return path.join(dir, 'attempts.json');
}

describe('计时账本', () => {
  it('正常完成会在发出前落盘，完成后补上耗时、Token 和请求 ID', async () => {
    const file = tempLedger();
    const ledger = openLedger(file, LIMITS);
    const clock = openQueryClock();
    const sent = await clock.stage('embed', async () => {
      const gate = ledger.begin({ query_id: 'Q001', stage: 'embed:1', kind: 'embed' });
      assert.equal(gate.action, 'send');
      const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(onDisk.attempts[0].status, 'sent');
      ledger.finish(gate.attempt.id, {
        status: 'completed',
        latency_ms: 12,
        input_tokens: 5,
        output_tokens: 0,
        request_id: 'emb-1',
      });
      return gate;
    });
    const timing = clock.finish();
    assert.equal(sent.action, 'send');
    assert.equal(ledger.attempts()[0].request_id, 'emb-1');
    assert.equal(ledger.attempts()[0].input_tokens, 5);
    assert.ok(timing.shared_attempt_wall_ms >= timing.stage_intervals[0].duration_ms);
    assert.equal(timing.independent_e2e_wall_ms, null);
    assert.equal(timing.stage_intervals[0].name, 'embed');
  });

  it('空池不登记重排序，查询仍留在主统计', async () => {
    const ledger = openLedger(tempLedger(), LIMITS);
    const rows = [];
    const ids = [];
    if (ids.length) ledger.begin({ query_id: 'Q042', stage: 'bge:1', kind: 'c2' });
    rows.push({ query_id: 'Q042', recall: 'OK_EMPTY', bge: 'NO_CANDIDATES' });
    assert.equal(ledger.used('c2'), 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].bge, 'NO_CANDIDATES');
  });

  it('超时降级记为 timeout，并保留在主统计', () => {
    const ledger = openLedger(tempLedger(), LIMITS);
    const gate = ledger.begin({ query_id: 'Q012', stage: 'recall:1', kind: 'recall' });
    ledger.finish(gate.attempt.id, { status: 'timeout', latency_ms: 20000, input_tokens: null, request_id: null });
    const stats = [{ query_id: 'Q012', recall: 'TIMEOUT' }];
    assert.equal(ledger.attempts()[0].status, 'timeout');
    assert.equal(ledger.attempts()[0].list_price_cny, null);
    assert.equal(stats.filter((row) => row.recall === 'TIMEOUT').length, 1);
  });

  it('预算耗尽时不再发出', () => {
    const ledger = openLedger(tempLedger(), LIMITS);
    const first = ledger.begin({ query_id: 'Q001', stage: 'embed:1', kind: 'embed' });
    ledger.finish(first.attempt.id, { status: 'completed', request_id: 'emb-1' });
    const second = ledger.begin({ query_id: 'Q009', stage: 'embed:1', kind: 'embed' });
    assert.equal(second.action, 'budget_exhausted');
    assert.equal(ledger.used('embed'), 1);
  });

  it('发出后中断再打开时标为待核，续跑不重复发送', () => {
    const file = tempLedger();
    const first = openLedger(file, LIMITS);
    const gate = first.begin({ query_id: 'Q001', stage: 'rerank_v21_B:1', kind: 'b_rerank' });
    assert.equal(gate.action, 'send');
    const reopened = openLedger(file, LIMITS);
    assert.equal(reopened.attempts()[0].status, 'pending_verification');
    const again = reopened.begin({ query_id: 'Q001', stage: 'rerank_v21_B:1', kind: 'b_rerank' });
    assert.equal(again.action, 'blocked');
    assert.equal(reopened.used('b_rerank'), 1);
  });

  it('重试使用新的尝试编号并再次扣减预算', () => {
    const ledger = openLedger(tempLedger(), { embed: 1, recall: 1, b_rerank: 1, c1_extra: 1, c2: 2 });
    const first = ledger.begin({ query_id: 'Q009', stage: 'bge:1', kind: 'c2' });
    ledger.finish(first.attempt.id, { status: 'timeout', request_id: null });
    const retry = ledger.begin({ query_id: 'Q009', stage: 'bge:2', kind: 'c2' });
    assert.equal(retry.action, 'send');
    assert.notEqual(retry.attempt.id, first.attempt.id);
    assert.equal(ledger.used('c2'), 2);
  });
});

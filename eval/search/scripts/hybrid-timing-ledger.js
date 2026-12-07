'use strict';

const fs = require('fs');
const path = require('path');

const COUNTED = new Set(['sent', 'pending_verification', 'completed', 'failed', 'timeout']);

function elapsedMs(started) {
  return Number((process.hrtime.bigint() - started) / 1000000n);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.partial`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
  fs.renameSync(temporary, file);
}

function openLedger(file, limits) {
  const state = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : { limits, attempts: [] };
  state.limits = limits;
  let changed = false;
  for (const attempt of state.attempts) {
    if (attempt.status === 'sent') {
      attempt.status = 'pending_verification';
      changed = true;
    }
  }
  const persist = () => writeJson(file, state);
  if (changed || !fs.existsSync(file)) persist();

  function used(kind) {
    return state.attempts.filter((attempt) => attempt.kind === kind && COUNTED.has(attempt.status)).length;
  }

  function begin(spec) {
    const key = `${spec.query_id}:${spec.stage}`;
    const same = state.attempts.filter((attempt) => attempt.key === key);
    const completed = same.find((attempt) => attempt.status === 'completed' || attempt.status === 'failed' || attempt.status === 'timeout' || attempt.status === 'no_candidates');
    if (completed) return { action: 'skip', attempt: completed };
    const pending = same.find((attempt) => attempt.status === 'pending_verification' || attempt.status === 'sent');
    if (pending) return { action: 'blocked', attempt: pending };
    if (used(spec.kind) >= limits[spec.kind]) {
      return { action: 'budget_exhausted', kind: spec.kind, used: used(spec.kind), limit: limits[spec.kind] };
    }
    const attempt = {
      id: `${key}#${same.length + 1}`,
      key,
      query_id: spec.query_id,
      stage: spec.stage,
      kind: spec.kind,
      status: 'sent',
      latency_ms: null,
      input_tokens: null,
      output_tokens: null,
      request_id: null,
      list_price_cny: null,
    };
    state.attempts.push(attempt);
    persist();
    return { action: 'send', attempt };
  }

  function finish(id, fields) {
    const attempt = state.attempts.find((item) => item.id === id);
    if (!attempt) throw new Error(`尝试不存在 ${id}`);
    if (attempt.status !== 'sent' && attempt.status !== 'pending_verification') {
      throw new Error(`尝试 ${id} 已是 ${attempt.status}`);
    }
    Object.assign(attempt, fields, { status: fields.status || 'completed' });
    persist();
    return attempt;
  }

  return { begin, finish, used, attempts: () => state.attempts.slice(), file };
}

function openIndependentClock() {
  const entry = process.hrtime.bigint();
  const stages = [];
  async function stage(name, task) {
    const started = process.hrtime.bigint();
    const value = await task();
    const ended = process.hrtime.bigint();
    stages.push({
      name,
      start_ms: Number((started - entry) / 1000000n),
      end_ms: Number((ended - entry) / 1000000n),
      duration_ms: Number((ended - started) / 1000000n),
    });
    return value;
  }
  function finish() {
    return {
      independent_e2e_wall_ms: elapsedMs(entry),
      stage_intervals: stages.slice(),
    };
  }
  return { stage, finish };
}

function openQueryClock() {
  const entry = process.hrtime.bigint();
  const stages = [];
  async function stage(name, task) {
    const started = process.hrtime.bigint();
    const value = await task();
    const ended = process.hrtime.bigint();
    stages.push({
      name,
      start_ms: Number((started - entry) / 1000000n),
      end_ms: Number((ended - entry) / 1000000n),
      duration_ms: Number((ended - started) / 1000000n),
    });
    return value;
  }
  function finish() {
    return {
      shared_attempt_wall_ms: elapsedMs(entry),
      stage_intervals: stages,
      independent_e2e_wall_ms: null,
    };
  }
  return { stage, finish };
}

module.exports = {
  COUNTED,
  elapsedMs,
  openIndependentClock,
  openLedger,
  openQueryClock,
};

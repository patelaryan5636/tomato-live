'use strict';

const { monitorEventLoopDelay, performance } = require('perf_hooks');

const SAMPLE_LIMIT = 1000;
const samples = new Map();
const eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });

function record(name, durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  let state = samples.get(name);
  if (!state) {
    state = { values: new Array(SAMPLE_LIMIT), count: 0, index: 0 };
    samples.set(name, state);
  }
  state.values[state.index] = durationMs;
  state.index = (state.index + 1) % SAMPLE_LIMIT;
  state.count = Math.min(state.count + 1, SAMPLE_LIMIT);
}

function summarize(values) {
  if (!values || values.count === 0) {
    return { count: 0, average_ms: null, p95_ms: null };
  }
  const recent = values.values.slice(0, values.count);
  const sorted = [...recent].sort((a, b) => a - b);
  return {
    count: values.count,
    average_ms: Number((recent.reduce((sum, value) => sum + value, 0) / recent.length).toFixed(2)),
    p95_ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
  };
}

function startEventLoopMonitoring() {
  eventLoopHistogram.enable();
}

function stopEventLoopMonitoring() {
  eventLoopHistogram.disable();
}

function eventLoopSnapshot() {
  if (!eventLoopHistogram.count) {
    return { mean_ms: null, p95_ms: null, max_ms: null };
  }
  const result = {
    mean_ms: Number((eventLoopHistogram.mean / 1e6).toFixed(2)),
    p95_ms: Number((eventLoopHistogram.percentile(95) / 1e6).toFixed(2)),
    max_ms: Number((eventLoopHistogram.max / 1e6).toFixed(2)),
  };
  eventLoopHistogram.reset();
  return result;
}

function requestTiming(name) {
  return (req, res, next) => {
    const started = performance.now();
    res.once('finish', () => record(name, performance.now() - started));
    next();
  };
}

function getSnapshot(pool, workerConcurrency) {
  return {
    event_loop_lag_ms: eventLoopSnapshot(),
    dispatch_job_duration_ms: summarize(samples.get('dispatch_job_duration_ms')),
    request_latency_ms: {
      offers: summarize(samples.get('offers_request_ms')),
      location: summarize(samples.get('location_request_ms')),
    },
    database_pool_wait_ms: summarize(samples.get('database_pool_wait_ms')),
    database_pool: {
      max: pool.options.max,
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount,
    },
    worker_concurrency: workerConcurrency,
  };
}

module.exports = {
  record,
  requestTiming,
  getSnapshot,
  startEventLoopMonitoring,
  stopEventLoopMonitoring,
};

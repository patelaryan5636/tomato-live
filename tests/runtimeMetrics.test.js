'use strict';

const runtimeMetrics = require('../src/metrics/runtime');

test('dispatch, request, and database timings are summarized for admin debug', () => {
  runtimeMetrics.record('dispatch_job_duration_ms', 10);
  runtimeMetrics.record('dispatch_job_duration_ms', 20);
  runtimeMetrics.record('dispatch_job_duration_ms', 30);
  runtimeMetrics.record('offers_request_ms', 2);
  runtimeMetrics.record('location_request_ms', 4);
  runtimeMetrics.record('database_pool_wait_ms', 6);

  const snapshot = runtimeMetrics.getSnapshot({
    options: { max: 10 },
    totalCount: 3,
    idleCount: 2,
    waitingCount: 1,
  }, 10);

  expect(snapshot.dispatch_job_duration_ms).toEqual({
    count: 3,
    average_ms: 20,
    p95_ms: 30,
  });
  expect(snapshot.request_latency_ms).toEqual({
    offers: { count: 1, average_ms: 2, p95_ms: 2 },
    location: { count: 1, average_ms: 4, p95_ms: 4 },
  });
  expect(snapshot.database_pool_wait_ms).toEqual({
    count: 1,
    average_ms: 6,
    p95_ms: 6,
  });
  expect(snapshot.database_pool).toEqual({
    max: 10,
    total: 3,
    idle: 2,
    waiting: 1,
  });
  expect(snapshot.worker_concurrency).toBe(10);
});

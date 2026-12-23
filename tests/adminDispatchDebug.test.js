'use strict';

require('dotenv').config();

const request = require('supertest');
const express = require('express');

jest.mock('../src/redis', () => ({
  zcount: jest.fn(),
  scard: jest.fn(),
  info: jest.fn(),
  call: jest.fn(),
  eval: jest.fn(),
}));
jest.mock('../src/modules/riders/location', () => ({
  LASTSEEN_KEY: 'riders:lastseen',
}));
jest.mock('../src/modules/dispatch/service', () => ({
  PENDING_DISPATCH_KEY: 'dispatch:pending',
}));
jest.mock('../src/modules/dispatch/worker', () => ({
  isWorkerReady: jest.fn(),
}));
jest.mock('../src/queue', () => ({
  dispatchQueue: {
    getJobCounts: jest.fn(),
  },
}));
jest.mock('../src/modules/admin/service', () => ({
  getDelayReport: jest.fn(),
}));
jest.mock('../src/modules/admin/reset', () => ({
  resetEvalData: jest.fn(),
}));
jest.mock('../src/modules/dispatch/bonus', () => ({
  getSurgeState: jest.fn(),
}));

const redis = require('../src/redis');
const { isWorkerReady } = require('../src/modules/dispatch/worker');
const { dispatchQueue } = require('../src/queue');
const { resetEvalData } = require('../src/modules/admin/reset');
const { signToken } = require('../src/modules/auth/jwt');
const adminRoutes = require('../src/modules/admin/routes');

const app = express();
app.use(express.json());
app.use('/api/admin', adminRoutes);

beforeEach(() => {
  jest.clearAllMocks();
  redis.zcount.mockResolvedValue(4);
  redis.scard.mockResolvedValue(2);
  redis.info.mockImplementation((section) => (
    section === 'memory'
      ? '# Memory\r\nused_memory:1048576\r\nused_memory_human:1.00M\r\n'
      : '# Server\r\nredis_version:7.2.4\r\n'
  ));
  redis.call.mockResolvedValue([]);
  redis.eval.mockResolvedValue(1);
  isWorkerReady.mockReturnValue(true);
  dispatchQueue.getJobCounts.mockResolvedValue({
    waiting: 5,
    active: 2,
    delayed: 3,
    failed: 1,
  });
  resetEvalData.mockResolvedValue({ reset: true });
});

test('dispatch debug is admin-only and reports queue, rider, pending, and Redis state', async () => {
  const unauthenticated = await request(app).get('/api/admin/dispatch-debug');
  expect(unauthenticated.status).toBe(401);

  const riderToken = signToken({ id: 'rider-1', role: 'rider' });
  const forbidden = await request(app)
    .get('/api/admin/dispatch-debug')
    .set('Authorization', `Bearer ${riderToken}`);
  expect(forbidden.status).toBe(403);

  const adminToken = signToken({ id: 'admin-1', role: 'admin' });
  const response = await request(app)
    .get('/api/admin/dispatch-debug')
    .set('Authorization', `Bearer ${adminToken}`);

  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    worker_ready: true,
    queue_counts: { waiting: 5, active: 2, delayed: 3, failed: 1 },
    online_riders: 4,
    dispatch_pending: 2,
    redis: {
      version: '7.2.4',
      geosearch_supported: true,
      lua_supported: true,
      memory: {
        used_memory_bytes: 1048576,
        used_memory_human: '1.00M',
      },
    },
  });
  expect(dispatchQueue.getJobCounts).toHaveBeenCalledWith(
    'waiting', 'active', 'delayed', 'failed'
  );
  expect(redis.zcount).toHaveBeenCalledWith(
    'riders:lastseen',
    expect.any(Number),
    '+inf'
  );
});

test('dispatch debug reports unavailable GEOSEARCH and Lua capabilities', async () => {
  redis.info.mockImplementation((section) => (
    section === 'memory'
      ? '# Memory\r\n'
      : '# Server\r\nredis_version:6.0.16\r\n'
  ));
  redis.call.mockRejectedValue(new Error("ERR unknown command 'GEOSEARCH'"));
  redis.eval.mockRejectedValue(new Error('NOPERM EVAL is not allowed'));

  const adminToken = signToken({ id: 'admin-1', role: 'admin' });
  const response = await request(app)
    .get('/api/admin/dispatch-debug')
    .set('Authorization', `Bearer ${adminToken}`);

  expect(response.status).toBe(200);
  expect(response.body.redis).toEqual({
    version: '6.0.16',
    geosearch_supported: false,
    lua_supported: false,
    memory: {
      used_memory_bytes: null,
      used_memory_human: null,
    },
  });
});

test('eval reset requires an admin and the exact confirmation body', async () => {
  const unauthenticated = await request(app).post('/api/admin/reset').send({ confirm: 'RESET' });
  expect(unauthenticated.status).toBe(401);

  const riderToken = signToken({ id: 'rider-1', role: 'rider' });
  const forbidden = await request(app)
    .post('/api/admin/reset')
    .set('Authorization', `Bearer ${riderToken}`)
    .send({ confirm: 'RESET' });
  expect(forbidden.status).toBe(403);

  const adminToken = signToken({ id: 'admin-1', role: 'admin' });
  const invalid = await request(app)
    .post('/api/admin/reset')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ confirm: 'reset' });
  expect(invalid.status).toBe(400);
  expect(resetEvalData).not.toHaveBeenCalled();

  const response = await request(app)
    .post('/api/admin/reset')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ confirm: 'RESET' });
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ reset: true });
  expect(resetEvalData).toHaveBeenCalledTimes(1);
});

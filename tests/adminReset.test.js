'use strict';

require('dotenv').config();
process.env.ENABLE_EVAL = 'true';

jest.mock('../src/redis', () => ({
  del: jest.fn().mockResolvedValue(4),
  smembers: jest.fn().mockResolvedValue([]),
  status: 'end',
  quit: jest.fn(),
}));
jest.mock('../src/queue', () => ({
  dispatchQueue: {
    pause: jest.fn().mockResolvedValue(undefined),
    resume: jest.fn().mockResolvedValue(undefined),
    obliterate: jest.fn().mockResolvedValue(undefined),
    getJobCounts: jest.fn().mockResolvedValue({ active: 0 }),
  },
}));
jest.mock('../src/modules/dispatch/worker', () => ({
  pauseWorker: jest.fn().mockResolvedValue(undefined),
  resumeWorker: jest.fn().mockResolvedValue(undefined),
}));

const testDb = require('./helpers/testDb');
const env = require('../src/config/env');
const { resetEvalData } = require('../src/modules/admin/reset');
const redis = require('../src/redis');
const { dispatchQueue } = require('../src/queue');
const { pauseWorker, resumeWorker } = require('../src/modules/dispatch/worker');

beforeAll(async () => {
  await testDb.setup();
});

afterAll(async () => {
  await testDb.teardown();
});

test('eval reset deletes eval data and riders while preserving admin users', async () => {
  const admin = await testDb.query(
    `INSERT INTO users (email, password_hash, role, name)
     VALUES ('reset-admin@test.local', 'hash', 'admin', 'Admin')
     RETURNING id`
  );
  const customer = await testDb.query(
    `INSERT INTO users (email, password_hash, role, name)
     VALUES ('reset-customer@test.local', 'hash', 'customer', 'Customer')
     RETURNING id`
  );
  const restaurant = await testDb.query(
    `INSERT INTO users (email, password_hash, role, name)
     VALUES ('reset-restaurant@test.local', 'hash', 'restaurant', 'Restaurant')
     RETURNING id`
  );
  const rider = await testDb.query(
    `INSERT INTO users (email, password_hash, role, name)
     VALUES ('reset-rider@test.local', 'hash', 'rider', 'Rider')
     RETURNING id`
  );
  await testDb.query('INSERT INTO riders (id) VALUES ($1)', [rider.rows[0].id]);

  const order = await testDb.query(
    `INSERT INTO orders (customer_id, restaurant_id, status, drop_lat, drop_lng)
     VALUES ($1, $2, 'READY', 12.9, 77.5)
     RETURNING id`,
    [customer.rows[0].id, restaurant.rows[0].id]
  );
  await testDb.query(
    `INSERT INTO offers (order_id, rider_id, status, expires_at)
     VALUES ($1, $2, 'PENDING', now() + interval '30 seconds')`,
    [order.rows[0].id, rider.rows[0].id]
  );
  await testDb.query(
    `INSERT INTO order_events (order_id, event) VALUES ($1, 'READY')`,
    [order.rows[0].id]
  );
  await testDb.query(
    `INSERT INTO idempotency_keys (customer_id, key, body_hash)
     VALUES ($1, 'reset-key', 'hash')`,
    [customer.rows[0].id]
  );
  await testDb.query(
    `INSERT INTO webhook_events (event_id, order_id, amount)
     VALUES ('reset-event', $1, 10)`,
    [order.rows[0].id]
  );

  env.ENABLE_EVAL = false;
  await expect(resetEvalData()).rejects.toMatchObject({ status: 403 });
  expect(dispatchQueue.pause).not.toHaveBeenCalled();

  env.ENABLE_EVAL = true;
  await expect(resetEvalData()).resolves.toEqual({ reset: true });

  for (const table of [
    'offers',
    'order_events',
    'idempotency_keys',
    'webhook_events',
    'orders',
    'riders',
  ]) {
    const { rows } = await testDb.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
    expect(rows[0].count).toBe(0);
  }
  const users = await testDb.query('SELECT id, role FROM users');
  expect(users.rows).toEqual([{ id: admin.rows[0].id, role: 'admin' }]);
  expect(redis.del).toHaveBeenCalledWith(
    'riders:geo',
    'riders:lastseen',
    'dispatch:pending',
    'dispatch:rounds',
    'dispatch:queued',
    'riders:offers:index'
  );
  expect(dispatchQueue.pause).toHaveBeenCalledTimes(1);
  expect(dispatchQueue.obliterate).toHaveBeenCalledTimes(1);
  expect(dispatchQueue.resume).toHaveBeenCalledTimes(1);
  expect(pauseWorker).toHaveBeenCalledTimes(1);
  expect(resumeWorker).toHaveBeenCalledTimes(1);
});

'use strict';

const mockJobs = [];

jest.mock('../src/db/index', () => ({
  query: jest.fn(),
}));
jest.mock('../src/redis/index', () => ({
  zcount: jest.fn(),
  smembers: jest.fn(),
  hmget: jest.fn(),
}));
jest.mock('../src/queue/index', () => ({
  DISPATCH_ROUNDS_KEY: 'dispatch:rounds',
  enqueueDispatch: jest.fn(async (orderId, attemptRound) => {
    mockJobs.push({ orderId, attemptRound });
  }),
}));
jest.mock('../src/modules/riders/location', () => ({
  LASTSEEN_KEY: 'riders:lastseen',
}));
jest.mock('../src/modules/dispatch/service', () => ({
  PENDING_DISPATCH_KEY: 'dispatch:pending',
}));

const db = require('../src/db/index');
const redis = require('../src/redis/index');
const { enqueueDispatch } = require('../src/queue/index');
const { sweepDispatchPending } = require('../src/modules/dispatch/sweeper');

beforeEach(() => {
  jest.clearAllMocks();
  mockJobs.length = 0;
});

test('500 pending orders enqueue nothing when there are no fresh riders', async () => {
  redis.zcount.mockResolvedValue(0);
  redis.smembers.mockResolvedValue(
    Array.from({ length: 500 }, (_, index) => `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`)
  );

  await expect(sweepDispatchPending()).resolves.toBe(0);

  expect(redis.zcount).toHaveBeenCalledWith(
    'riders:lastseen',
    expect.any(Number),
    '+inf'
  );
  expect(redis.smembers).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
  expect(enqueueDispatch).not.toHaveBeenCalled();
  expect(mockJobs).toHaveLength(0);
});

test('enqueues oldest pending orders first, capped at two per fresh rider', async () => {
  const pendingIds = Array.from(
    { length: 500 },
    (_, index) => `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`
  );
  const oldestIds = pendingIds.slice(0, 4);
  redis.zcount.mockResolvedValue(2);
  redis.smembers.mockResolvedValue(pendingIds);
  db.query.mockResolvedValue({ rows: oldestIds.map((id) => ({ id })) });
  redis.hmget.mockResolvedValue(['3', '2', '1', '0']);

  await expect(sweepDispatchPending()).resolves.toBe(4);

  expect(db.query).toHaveBeenCalledWith(
    expect.stringContaining('ORDER BY o.created_at ASC, o.id ASC'),
    [pendingIds, 4]
  );
  expect(mockJobs).toEqual([
    { orderId: oldestIds[0], attemptRound: 3 },
    { orderId: oldestIds[1], attemptRound: 2 },
    { orderId: oldestIds[2], attemptRound: 1 },
    { orderId: oldestIds[3], attemptRound: 0 },
  ]);
});

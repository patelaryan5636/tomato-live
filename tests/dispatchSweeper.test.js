'use strict';

jest.mock('../src/db/index', () => ({
  query: jest.fn(),
}));
jest.mock('../src/redis/index', () => ({
  set: jest.fn(),
  zcount: jest.fn(),
  scard: jest.fn(),
  smembers: jest.fn(),
  hmget: jest.fn(),
  eval: jest.fn(),
}));
jest.mock('../src/queue/index', () => ({
  DISPATCH_QUEUED_KEY: 'dispatch:queued',
  DISPATCH_ROUNDS_KEY: 'dispatch:rounds',
  enqueueDispatchBatch: jest.fn(),
  rebuildDispatchQueuedIndex: jest.fn(),
}));

const db = require('../src/db/index');
const redis = require('../src/redis/index');
const {
  enqueueDispatchBatch,
  rebuildDispatchQueuedIndex,
} = require('../src/queue/index');
const { schedulePendingDispatch } = require('../src/modules/dispatch/scheduler');
const { sweepDispatchPending } = require('../src/modules/dispatch/sweeper');

const pendingIds = Array.from(
  { length: 500 },
  (_, index) => `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`
);

beforeEach(() => {
  jest.clearAllMocks();
  redis.set.mockResolvedValue('OK');
  redis.zcount.mockResolvedValue(0);
  redis.scard.mockResolvedValue(0);
  redis.smembers.mockResolvedValue(pendingIds);
  redis.hmget.mockResolvedValue(pendingIds.map(() => '0'));
  redis.eval.mockResolvedValue(1);
  db.query.mockResolvedValue({ rows: [] });
  enqueueDispatchBatch.mockResolvedValue([]);
  rebuildDispatchQueuedIndex.mockResolvedValue(0);
});

test('500 pending orders schedule no jobs when no riders are fresh', async () => {
  await expect(sweepDispatchPending()).resolves.toBe(0);

  expect(redis.zcount).toHaveBeenCalledWith(
    'riders:lastseen',
    expect.any(Number),
    '+inf'
  );
  expect(redis.scard).not.toHaveBeenCalled();
  expect(redis.smembers).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
  expect(enqueueDispatchBatch).not.toHaveBeenCalled();
  expect(rebuildDispatchQueuedIndex).not.toHaveBeenCalled();
});

test('schedules oldest orders first, capped at two jobs per fresh rider', async () => {
  redis.zcount.mockResolvedValue(2);
  redis.smembers
    .mockResolvedValueOnce(pendingIds)
    .mockResolvedValueOnce([]);
  db.query.mockResolvedValue({ rows: pendingIds.slice(0, 4).map((id) => ({ id })) });

  await expect(schedulePendingDispatch()).resolves.toBe(4);

  expect(db.query).toHaveBeenCalledWith(
    expect.stringContaining('ORDER BY o.created_at ASC, o.id ASC'),
    [pendingIds, 4]
  );
  expect(enqueueDispatchBatch).toHaveBeenCalledWith([
    { orderId: pendingIds[0], attemptRound: 0 },
    { orderId: pendingIds[1], attemptRound: 0 },
    { orderId: pendingIds[2], attemptRound: 0 },
    { orderId: pendingIds[3], attemptRound: 0 },
  ]);
  expect(rebuildDispatchQueuedIndex).toHaveBeenCalledTimes(1);
  expect(redis.eval).toHaveBeenCalled();
});

test('does not exceed remaining fresh-rider job slots', async () => {
  redis.zcount.mockResolvedValue(100);
  redis.scard.mockResolvedValue(199);
  redis.smembers
    .mockResolvedValueOnce(pendingIds)
    .mockResolvedValueOnce([]);
  db.query.mockResolvedValue({ rows: [{ id: pendingIds[0] }] });

  await expect(schedulePendingDispatch()).resolves.toBe(1);

  expect(db.query).toHaveBeenCalledWith(expect.any(String), [pendingIds, 1]);
  expect(enqueueDispatchBatch).toHaveBeenCalledTimes(1);
});

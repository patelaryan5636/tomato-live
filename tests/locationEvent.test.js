'use strict';

jest.mock('../src/redis/index', () => ({
  eval: jest.fn(),
  call: jest.fn(),
  zmscore: jest.fn(),
}));
jest.mock('../src/modules/tracking/pubsub', () => ({
  publishRiderLocation: jest.fn(),
}));
jest.mock('../src/modules/dispatch/scheduler', () => ({
  triggerDispatch: jest.fn(),
}));

const redis = require('../src/redis/index');
const { triggerDispatch } = require('../src/modules/dispatch/scheduler');
const { setLocation, findNearbyRiders } = require('../src/modules/riders/location');

beforeEach(() => {
  jest.clearAllMocks();
});

test('location writes GEO and last-seen atomically, scheduling only on a comeback', async () => {
  redis.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

  await expect(setLocation('rider-1', 12.9, 77.5)).resolves.toBe(true);
  await expect(setLocation('rider-1', 12.9, 77.5)).resolves.toBe(false);

  expect(redis.eval).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining("redis.call('GEOADD'"),
    2,
    'riders:geo',
    'riders:lastseen',
    'rider-1',
    77.5,
    12.9,
    expect.any(Number),
    expect.any(Number)
  );
  expect(triggerDispatch).toHaveBeenCalledTimes(1);
  expect(triggerDispatch).toHaveBeenCalledWith('rider came online');
});

test('filters nearby riders with a single batched last-seen lookup', async () => {
  redis.call.mockResolvedValue([
    ['rider-fresh', '0.1', ['77.5', '12.9']],
    ['rider-stale', '0.2', ['77.5', '12.9']],
  ]);
  redis.zmscore.mockResolvedValue([
    String(Math.floor(Date.now() / 1000)),
    String(Math.floor(Date.now() / 1000) - 120),
  ]);

  await expect(findNearbyRiders(12.9, 77.5, 5)).resolves.toEqual([
    { id: 'rider-fresh', distanceKm: 0.1 },
  ]);
  expect(redis.zmscore).toHaveBeenCalledWith(
    'riders:lastseen',
    'rider-fresh',
    'rider-stale'
  );
});

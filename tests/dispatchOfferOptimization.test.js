'use strict';

jest.mock('../src/db/index', () => ({
  query: jest.fn(),
  connect: jest.fn(),
}));
jest.mock('../src/redis/index', () => ({
  srem: jest.fn(),
  hdel: jest.fn(),
}));
jest.mock('../src/modules/riders/location', () => ({
  findNearbyRiders: jest.fn(),
}));
jest.mock('../src/modules/riders/offerCache', () => ({
  cacheRiderOffer: jest.fn(),
  removeCachedRiderOffer: jest.fn(),
}));
jest.mock('../src/modules/dispatch/scheduler', () => ({
  triggerDispatch: jest.fn(),
}));
jest.mock('../src/queue/index', () => ({
  scheduleExpiry: jest.fn(),
  DISPATCH_ROUNDS_KEY: 'dispatch:rounds',
}));
jest.mock('../src/modules/dispatch/bonus', () => ({
  getSurgeState: jest.fn(),
  canAddToBatch: jest.fn(),
}));

const db = require('../src/db/index');
const redis = require('../src/redis/index');
const { findNearbyRiders } = require('../src/modules/riders/location');
const { cacheRiderOffer } = require('../src/modules/riders/offerCache');
const { scheduleExpiry } = require('../src/queue/index');
const { getSurgeState, canAddToBatch } = require('../src/modules/dispatch/bonus');
const { tryCreateOffer } = require('../src/modules/dispatch/service');

beforeEach(() => {
  jest.clearAllMocks();
});

test('offer creation uses one precheck query for live offer and round history', async () => {
  const expiry = new Date(Date.now() + 30_000);
  db.query.mockResolvedValue({
    rows: [{
      id: 'order-1',
      status: 'READY',
      rider_id: null,
      pickup_lat: '12.9',
      pickup_lng: '77.5',
      drop_lat: '12.91',
      drop_lng: '77.51',
      has_live_offer: false,
      is_oldest: true,
      already_offered_riders: [],
    }],
  });
  const client = {
    query: jest.fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        rows: [{
          id: 'order-1',
          status: 'READY',
          rider_id: null,
          pickup_lat: '12.9',
          pickup_lng: '77.5',
          drop_lat: '12.91',
          drop_lng: '77.51',
          has_live_offer: false,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'rider-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'offer-1', expires_at: expiry }] })
      .mockResolvedValueOnce({}),
    release: jest.fn(),
  };
  db.connect.mockResolvedValue(client);
  findNearbyRiders.mockResolvedValue([{ id: 'rider-1' }]);
  getSurgeState.mockResolvedValue({ radius_km: 5 });
  canAddToBatch.mockReturnValue(true);

  await expect(tryCreateOffer('order-1', 0)).resolves.toMatchObject({
    offered: true,
    offerId: 'offer-1',
    riderId: 'rider-1',
  });

  expect(db.query).toHaveBeenCalledTimes(1);
  expect(db.query.mock.calls[0][0]).toContain('already_offered_riders');
  expect(db.query.mock.calls[0][0]).toContain('has_live_offer');
  expect(client.query).toHaveBeenCalledTimes(6);
  expect(cacheRiderOffer).toHaveBeenCalledWith('rider-1', 'offer-1', 'order-1', expiry);
  expect(scheduleExpiry).toHaveBeenCalledWith('order-1', 'offer-1', 0);
  expect(redis.srem).toHaveBeenCalled();
  expect(redis.hdel).toHaveBeenCalled();
});

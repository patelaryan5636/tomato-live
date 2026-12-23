'use strict';

jest.mock('../src/redis/index', () => ({
  eval: jest.fn(),
  zrangebyscore: jest.fn(),
}));

const redis = require('../src/redis/index');
const {
  cacheRiderOffer,
  getCachedRiderOffers,
  removeCachedRiderOffer,
  riderOffersKey,
  OFFER_CACHE_INDEX_KEY,
} = require('../src/modules/riders/offerCache');

beforeEach(() => {
  jest.clearAllMocks();
});

test('stores offer identity and expiration atomically in the rider cache', async () => {
  const expiresAt = new Date(Date.now() + 30_000);
  await cacheRiderOffer('rider-1', 'offer-1', 'order-1', expiresAt);

  expect(redis.eval).toHaveBeenCalledWith(
    expect.stringContaining("redis.call('ZADD'"),
    2,
    riderOffersKey('rider-1'),
    OFFER_CACHE_INDEX_KEY,
    Math.ceil(expiresAt.getTime() / 1000),
    'offer-1|order-1',
    'rider-1',
    Math.ceil(expiresAt.getTime() / 1000) + 10
  );
});

test('returns only unexpired offer IDs in the contract shape', async () => {
  redis.zrangebyscore.mockResolvedValue(['offer-1|order-1']);

  await expect(getCachedRiderOffers('rider-1')).resolves.toEqual([
    { offer_id: 'offer-1', order_id: 'order-1' },
  ]);
  expect(redis.zrangebyscore).toHaveBeenCalledWith(
    riderOffersKey('rider-1'),
    expect.stringMatching(/^\(\d+$/),
    '+inf'
  );
});

test('removes an offer and its rider index entry atomically when empty', async () => {
  await removeCachedRiderOffer('rider-1', 'offer-1', 'order-1');

  expect(redis.eval).toHaveBeenCalledWith(
    expect.stringContaining("redis.call('ZREM'"),
    2,
    riderOffersKey('rider-1'),
    OFFER_CACHE_INDEX_KEY,
    'offer-1|order-1',
    'rider-1'
  );
});

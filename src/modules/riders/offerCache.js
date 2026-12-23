'use strict';

const redis = require('../../redis/index');

const OFFER_CACHE_PREFIX = 'riders:offers:';
const OFFER_CACHE_INDEX_KEY = 'riders:offers:index';

const ADD_OFFER_SCRIPT = `
  redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
  redis.call('SADD', KEYS[2], ARGV[3])
  redis.call('EXPIREAT', KEYS[1], ARGV[4])
  return 1
`;

const REMOVE_OFFER_SCRIPT = `
  redis.call('ZREM', KEYS[1], ARGV[1])
  if redis.call('ZCARD', KEYS[1]) == 0 then
    redis.call('DEL', KEYS[1])
    redis.call('SREM', KEYS[2], ARGV[2])
  end
  return 1
`;

function riderOffersKey(riderId) {
  return `${OFFER_CACHE_PREFIX}${riderId}`;
}

function offerMember(offerId, orderId) {
  return `${offerId}|${orderId}`;
}

async function cacheRiderOffer(riderId, offerId, orderId, expiresAt) {
  const expirySeconds = Math.ceil(new Date(expiresAt).getTime() / 1000);
  if (!Number.isFinite(expirySeconds)) {
    throw new Error('Offer expiration timestamp is invalid');
  }
  await redis.eval(
    ADD_OFFER_SCRIPT,
    2,
    riderOffersKey(riderId),
    OFFER_CACHE_INDEX_KEY,
    expirySeconds,
    offerMember(offerId, orderId),
    riderId,
    expirySeconds + 10
  );
}

async function getCachedRiderOffers(riderId) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const members = await redis.zrangebyscore(
    riderOffersKey(riderId),
    `(${nowSeconds}`,
    '+inf'
  );
  return members.map((member) => {
    const separator = member.indexOf('|');
    return {
      offer_id: member.slice(0, separator),
      order_id: member.slice(separator + 1),
    };
  });
}

async function removeCachedRiderOffer(riderId, offerId, orderId) {
  await redis.eval(
    REMOVE_OFFER_SCRIPT,
    2,
    riderOffersKey(riderId),
    OFFER_CACHE_INDEX_KEY,
    offerMember(offerId, orderId),
    riderId
  );
}

module.exports = {
  cacheRiderOffer,
  getCachedRiderOffers,
  removeCachedRiderOffer,
  riderOffersKey,
  OFFER_CACHE_INDEX_KEY,
};

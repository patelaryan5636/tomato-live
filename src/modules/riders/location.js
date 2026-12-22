'use strict';

/**
 * Location storage module.
 *
 * All reads/writes go to Redis only — no Postgres per ping.
 * Keys:
 *   riders:geo       — Redis GEO set (longitude first per Redis convention)
 *   riders:lastseen  — Redis sorted set, score = unix timestamp of last ping
 */

const redis = require('../../redis/index');
const { publishRiderLocation } = require('../tracking/pubsub');

const GEO_KEY      = 'riders:geo';
const LASTSEEN_KEY = 'riders:lastseen';

/**
 * Store a rider's location.
 * @param {string} riderId
 * @param {number} lat
 * @param {number} lng
 */
async function setLocation(riderId, lat, lng) {
  const now = Math.floor(Date.now() / 1000);
  // Redis GEOADD expects longitude FIRST, then latitude
  await redis.geoadd(GEO_KEY, lng, lat, riderId);
  await redis.zadd(LASTSEEN_KEY, now, riderId);
  await publishRiderLocation(riderId, {
    lat,
    lng,
    updated_at: new Date(now * 1000).toISOString(),
  });
}

/**
 * Get the last-seen timestamp for a rider (unix seconds), or null.
 */
async function getLastSeen(riderId) {
  const score = await redis.zscore(LASTSEEN_KEY, riderId);
  return score ? parseInt(score, 10) : null;
}

/**
 * Find riders within radiusKm of a point, nearest first.
 * Returns array of { id, distanceKm }.
 * Only includes riders seen within the last 60 s.
 */
async function findNearbyRiders(lat, lng, radiusKm) {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - 60;

  // GEOSEARCH: find all members within radius, sorted by distance
  // ioredis geosearch: GEOSEARCH key FROMMEMBER|FROMLONLAT ...
  const results = await redis.call(
    'GEOSEARCH',
    GEO_KEY,
    'FROMLONLAT', lng, lat,
    'BYRADIUS', radiusKm, 'km',
    'ASC',
    'WITHCOORD',
    'WITHDIST',
    'COUNT', 100
  );

  if (!results || results.length === 0) return [];

  // results is array of [name, dist, [lon, lat]]
  const nearby = [];
  for (const entry of results) {
    const riderId = entry[0];
    const distanceKm = parseFloat(entry[1]);

    // Filter by last-seen within 60 s
    const lastSeen = await redis.zscore(LASTSEEN_KEY, riderId);
    if (!lastSeen || parseInt(lastSeen, 10) < cutoff) continue;

    nearby.push({ id: riderId, distanceKm });
  }

  return nearby;
}

/**
 * Remove a single rider from both Redis location sets (called on logout/offline).
 */
async function removeRider(riderId) {
  await redis.zrem(LASTSEEN_KEY, riderId);
  await redis.zrem(GEO_KEY, riderId);
}

/**
 * Offline sweeper: remove all riders silent for ≥ 60 s from both sets.
 * Called by the background sweeper interval.
 * Returns the number of riders removed.
 */
async function sweepOfflineRiders() {
  const cutoff = Math.floor(Date.now() / 1000) - 60;
  // Find members with score (last seen) <= cutoff
  const stale = await redis.zrangebyscore(LASTSEEN_KEY, '-inf', cutoff);
  if (stale.length === 0) return 0;

  await redis.zrem(LASTSEEN_KEY, ...stale);
  await redis.zrem(GEO_KEY, ...stale);
  return stale.length;
}

/**
 * Get a rider's current position from Redis GEO.
 * Returns { lat, lng } or null if not found.
 */
async function getRiderPosition(riderId) {
  const pos = await redis.geopos(GEO_KEY, riderId);
  if (!pos || !pos[0]) return null;
  const [lng, lat] = pos[0];
  return { lat: parseFloat(lat), lng: parseFloat(lng) };
}

module.exports = {
  setLocation,
  getLastSeen,
  findNearbyRiders,
  removeRider,
  sweepOfflineRiders,
  getRiderPosition,
  GEO_KEY,
  LASTSEEN_KEY,
};

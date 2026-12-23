'use strict';

const db = require('../../db/index');
const redis = require('../../redis/index');
const { LASTSEEN_KEY } = require('../riders/location');
const env = require('../../config/env');

const MAX_BATCH_ORDERS = 2;
const MAX_PICKUP_DISTANCE_KM = 1;
const MIN_DIRECTION_COSINE = Math.cos(Math.PI / 4);

function getSurgeLevel(waitingOrders, freeRiders) {
  if (waitingOrders <= freeRiders) return 0;
  if (waitingOrders <= freeRiders * 2) return 1;
  return 2;
}

async function getSurgeState() {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const [waitingResult, onlineRiderIds] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS count
       FROM orders
       WHERE status = 'READY' AND rider_id IS NULL`
    ),
    redis.zrangebyscore(LASTSEEN_KEY, nowSeconds - 60, '+inf'),
  ]);
  const waitingOrders = waitingResult.rows[0].count;

  let freeRiders = 0;
  if (onlineRiderIds.length) {
    const freeResult = await db.query(
      `SELECT COUNT(*)::int AS count
       FROM riders r
       WHERE r.id = ANY($1::uuid[])
         AND r.active_count + (
           SELECT COUNT(*)
           FROM offers f
           WHERE f.rider_id = r.id
             AND f.status = 'PENDING'
             AND f.expires_at > now()
         ) < r.capacity`,
      [onlineRiderIds]
    );
    freeRiders = freeResult.rows[0].count;
  }

  const level = getSurgeLevel(waitingOrders, freeRiders);
  const baseRadius = env.DISPATCH_RADIUS_KM || 5;
  const radii = [
    baseRadius,
    Math.max(baseRadius + 1, 8),
    Math.max(baseRadius + 2, 12),
  ];
  return {
    level,
    radius_km: radii[level],
    waiting_orders: waitingOrders,
    free_riders: freeRiders,
  };
}

function haversineKm(pointA, pointB) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latDelta = radians(pointB.lat - pointA.lat);
  const lngDelta = radians(pointB.lng - pointA.lng);
  const a = Math.sin(latDelta / 2) ** 2 +
    Math.cos(radians(pointA.lat)) * Math.cos(radians(pointB.lat)) *
    Math.sin(lngDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function directionVector(order) {
  const meanLat = (Number(order.pickup_lat) + Number(order.drop_lat)) / 2;
  return {
    east: (Number(order.drop_lng) - Number(order.pickup_lng)) *
      Math.cos(meanLat * Math.PI / 180),
    north: Number(order.drop_lat) - Number(order.pickup_lat),
  };
}

function canBatchOrders(first, second) {
  const firstPickup = { lat: Number(first.pickup_lat), lng: Number(first.pickup_lng) };
  const secondPickup = { lat: Number(second.pickup_lat), lng: Number(second.pickup_lng) };
  if (haversineKm(firstPickup, secondPickup) > MAX_PICKUP_DISTANCE_KM) return false;

  const firstDirection = directionVector(first);
  const secondDirection = directionVector(second);
  const firstLength = Math.hypot(firstDirection.east, firstDirection.north);
  const secondLength = Math.hypot(secondDirection.east, secondDirection.north);
  if (firstLength === 0 || secondLength === 0) return false;

  const cosine = (
    firstDirection.east * secondDirection.east +
    firstDirection.north * secondDirection.north
  ) / (firstLength * secondLength);
  return cosine >= MIN_DIRECTION_COSINE;
}

function canAddToBatch(existingOrders, candidate) {
  return existingOrders.length < MAX_BATCH_ORDERS &&
    existingOrders.every((order) => canBatchOrders(order, candidate));
}

module.exports = {
  getSurgeLevel,
  getSurgeState,
  canBatchOrders,
  canAddToBatch,
  MAX_BATCH_ORDERS,
};

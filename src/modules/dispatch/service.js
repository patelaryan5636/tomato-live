'use strict';

/**
 * Dispatch service — the most important module in the system.
 *
 * Correctness guarantees (do not weaken):
 *   - SELECT … FOR UPDATE on orders: prevents two workers racing the same order.
 *   - SELECT … FOR UPDATE SKIP LOCKED on riders: lets workers grab different riders.
 *   - Partial unique index on offers(order_id) WHERE status='PENDING': last-resort guard.
 *   - Lock ORDER before RIDER before OFFER everywhere — prevents deadlocks.
 *
 * Locking queries are grouped into a single SQL statement where doing so
 * preserves the required ORDER → RIDER → OFFER lock sequence.
 */

const db    = require('../../db/index');
const redis = require('../../redis/index');
const { findNearbyRiders } = require('../riders/location');
const {
  cacheRiderOffer,
  removeCachedRiderOffer,
} = require('../riders/offerCache');
const { triggerDispatch } = require('./scheduler');
const {
  scheduleExpiry,
  DISPATCH_ROUNDS_KEY,
} = require('../../queue/index');
const { createError }      = require('../../middleware/errorHandler');
const { getSurgeState, canAddToBatch } = require('./bonus');

const PENDING_DISPATCH_KEY = 'dispatch:pending';

// ─── Safety-net helpers ───────────────────────────────────────────────────────

async function addToDispatchSet(orderId, attemptRound = 0) {
  await Promise.all([
    redis.sadd(PENDING_DISPATCH_KEY, orderId),
    redis.hset(DISPATCH_ROUNDS_KEY, orderId, attemptRound),
  ]);
}
async function advanceDispatchRound(orderId, attemptRound) {
  await redis.hset(DISPATCH_ROUNDS_KEY, orderId, attemptRound + 1);
}
async function removeFromDispatchSet(orderId) {
  await Promise.all([
    redis.srem(PENDING_DISPATCH_KEY, orderId),
    redis.hdel(DISPATCH_ROUNDS_KEY, orderId),
  ]);
}
async function getDispatchPending() {
  return redis.smembers(PENDING_DISPATCH_KEY);
}

async function rebuildDispatchSet() {
  const { rows } = await db.query(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM offers f
         WHERE f.order_id = o.id
           AND f.status = 'PENDING'
           AND f.expires_at > now()
       )`
  );
  await redis.del(PENDING_DISPATCH_KEY, DISPATCH_ROUNDS_KEY);
  if (rows.length === 0) return;
  const rounds = rows.flatMap((row) => [row.id, 0]);
  await Promise.all([
    redis.sadd(PENDING_DISPATCH_KEY, ...rows.map((row) => row.id)),
    redis.hset(DISPATCH_ROUNDS_KEY, ...rounds),
  ]);
  console.log(`Dispatch set rebuilt: ${rows.length} order(s) pending`);
}

// ─── Create offer ─────────────────────────────────────────────────────────────

async function tryCreateOffer(orderId, attemptRound) {
  const { rows: orderRows } = await db.query(
    `SELECT o.id, o.status, o.rider_id, o.pickup_lat, o.pickup_lng,
            EXISTS (
              SELECT 1 FROM offers f
              WHERE f.order_id = o.id
                AND f.status = 'PENDING'
                AND f.expires_at > now()
            ) AS has_live_offer,
            NOT EXISTS (
              SELECT 1
              FROM orders older
              WHERE older.status = 'READY'
                AND older.rider_id IS NULL
                AND (older.created_at, older.id) < (o.created_at, o.id)
                AND NOT EXISTS (
                  SELECT 1 FROM offers f
                  WHERE f.order_id = older.id
                    AND f.status = 'PENDING'
                    AND f.expires_at > now()
                )
            ) AS is_oldest,
            COALESCE(ARRAY(
              SELECT f.rider_id::text
              FROM offers f
              WHERE f.order_id = o.id
                AND f.dispatch_round = $2
            ), ARRAY[]::text[]) AS already_offered_riders
     FROM orders o
     WHERE o.id = $1`,
    [orderId, attemptRound]
  );
  if (!orderRows.length) return { offered: false, reason: 'NOT_FOUND' };
  const order = orderRows[0];
  if (order.status !== 'READY' || order.rider_id !== null)
    return { offered: false, reason: 'NOT_READY' };
  if (order.has_live_offer) return { offered: false, reason: 'OFFER_EXISTS' };
  if (!order.is_oldest) {
    return { offered: false, reason: 'WAITING_FOR_OLDER_ORDER' };
  }

  const pickupLat = order.pickup_lat ? parseFloat(order.pickup_lat) : null;
  const pickupLng = order.pickup_lng ? parseFloat(order.pickup_lng) : null;
  if (pickupLat === null || pickupLng === null)
    return { offered: false, reason: 'NO_PICKUP_LOCATION' };

  // RT-2: Redis GEOSEARCH (not a DB round-trip)
  const surge = await getSurgeState();
  const nearby = await findNearbyRiders(pickupLat, pickupLng, surge.radius_km);
  if (!nearby.length) return { offered: false, reason: 'NO_RIDER' };

  // Only riders already offered this order in this round are excluded.
  const alreadyOffered = new Set(order.already_offered_riders || []);
  let batchFailure = null;

  for (const { id: riderId } of nearby) {
    if (alreadyOffered.has(riderId)) continue;
    const result = await tryOfferOneRider(orderId, riderId, attemptRound);
    if (result.offered) {
      await cacheRiderOffer(riderId, result.offerId, orderId, result.expiresAt);
      await scheduleExpiry(orderId, result.offerId, attemptRound);
      await removeFromDispatchSet(orderId);
      return result;
    }
    if (result.reason === 'OFFER_EXISTS') return result;
    if (result.reason === 'BATCH_INCOMPATIBLE' || result.reason === 'BATCH_LIMIT') {
      batchFailure = result.reason;
    }
  }
  return { offered: false, reason: batchFailure || 'ALL_TRIED' };
}

async function tryOfferOneRider(orderId, riderId, attemptRound) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Lock the order first and check for a live offer in the same round trip.
    const { rows: oRows } = await client.query(
      `      SELECT o.id, o.status, o.rider_id,
             o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng,
              EXISTS (
                SELECT 1 FROM offers f
                WHERE f.order_id = o.id
                  AND f.status = 'PENDING'
                  AND f.expires_at > now()
              ) AS has_live_offer
       FROM orders o
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );
    if (!oRows.length || oRows[0].status !== 'READY' || oRows[0].rider_id !== null) {
      await client.query('ROLLBACK');
      return { offered: false, reason: 'NOT_READY' };
    }
    if (oRows[0].has_live_offer) {
      await client.query('ROLLBACK');
      return { offered: false, reason: 'OFFER_EXISTS' };
    }

    // Lock the rider after the order. The capacity query below runs in a new
    // statement snapshot, after any transaction holding this rider has committed.
    const { rows: rRows } = await client.query(
      `SELECT id FROM riders WHERE id = $1 FOR UPDATE SKIP LOCKED`,
      [riderId]
    );
    if (!rRows.length) { await client.query('ROLLBACK'); return { offered: false }; }

    const { rows: commitments } = await client.query(
      `SELECT o.id, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
       FROM orders o
       WHERE o.rider_id = $1 AND o.id <> $2
         AND o.status IN ('READY', 'PICKED_UP')
       UNION ALL
       SELECT o.id, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
       FROM offers f
       JOIN orders o ON o.id = f.order_id
       WHERE f.rider_id = $1 AND f.status = 'PENDING'
         AND f.expires_at > now() AND o.id <> $2
         AND o.rider_id IS NULL`,
      [riderId, orderId]
    );
    if (!canAddToBatch(commitments, oRows[0])) {
      await client.query('ROLLBACK');
      return {
        offered: false,
        reason: commitments.length >= 2 ? 'BATCH_LIMIT' : 'BATCH_INCOMPATIBLE',
      };
    }

    // A single guarded INSERT checks live pending-offer capacity after the
    // rider lock and lets the partial unique index arbitrate any final race.
    const { rows: offerRows } = await client.query(
      `INSERT INTO offers (order_id, rider_id, status, expires_at, dispatch_round)
       SELECT $1, r.id, 'PENDING', now() + interval '30 seconds', $3
       FROM riders r
       WHERE r.id = $2
         AND r.active_count + (
           SELECT COUNT(*) FROM offers f
           WHERE f.rider_id = r.id
             AND f.status = 'PENDING'
             AND f.expires_at > now()
         ) < r.capacity
         AND NOT EXISTS (
           SELECT 1 FROM offers f
           WHERE f.order_id = $1 AND f.status = 'PENDING'
         )
       RETURNING id, expires_at`,
      [orderId, riderId, attemptRound]
    );
    if (!offerRows.length) {
      await client.query('ROLLBACK');
      return { offered: false, reason: 'AT_CAPACITY' };
    }

    await client.query('COMMIT');
    return {
      offered: true,
      offerId: offerRows[0].id,
      riderId,
      expiresAt: offerRows[0].expires_at,
    };

  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    if (err.code === '23505') return { offered: false, reason: 'OFFER_EXISTS' };
    throw err;
  } finally {
    client.release();
  }
}

// ─── Accept offer ─────────────────────────────────────────────────────────────

/**
 * Accept an offer.
 * Lock order: ORDER → RIDER → OFFER (spec lock order, prevents deadlocks).
 *
 * The lock query acquires ORDER, RIDER, then OFFER through dependent
 * materialized CTEs. The write query assigns, updates capacity, expires sibling
 * offers, and logs the event together, reducing the transaction to four DB
 * round trips (BEGIN, lock query, write query, COMMIT).
 */
async function acceptOffer(offerId, riderId) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');  // RT-1

    const { rows: lockRows } = await client.query(
      `WITH order_lock AS MATERIALIZED (
         SELECT o.*, f.rider_id AS offer_rider_id
         FROM offers f
         JOIN orders o ON o.id = f.order_id
         WHERE f.id = $1
         FOR UPDATE OF o
       ),
       rider_lock AS MATERIALIZED (
         SELECT r.id, r.capacity, r.active_count
         FROM riders r
         WHERE r.id = $2
           AND EXISTS (SELECT 1 FROM order_lock)
         FOR UPDATE
       ),
       offer_lock AS MATERIALIZED (
         SELECT f.id, f.status, f.expires_at
         FROM offers f
         WHERE f.id = $1
           AND EXISTS (SELECT 1 FROM order_lock)
           AND EXISTS (SELECT 1 FROM rider_lock)
         FOR UPDATE
       )
       SELECT order_lock.*,
              rider_lock.capacity,
              rider_lock.active_count,
              offer_lock.status AS offer_status,
              offer_lock.expires_at
       FROM order_lock
       JOIN rider_lock ON rider_lock.id = $2
       JOIN offer_lock ON offer_lock.id = $1`,
      [offerId, riderId]
    );
    if (!lockRows.length) {
      await client.query('ROLLBACK');
      throw createError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }
    const locked = lockRows[0];
    if (locked.offer_rider_id !== riderId) {
      await client.query('ROLLBACK');
      throw createError(403, 'FORBIDDEN', 'This offer does not belong to you');
    }

    // ── Idempotent repeat by same rider ──
    if (locked.offer_status === 'ACCEPTED' && locked.rider_id === riderId) {
      await client.query('ROLLBACK');
      await removeCachedRiderOffer(riderId, offerId, locked.id);
      return locked;
    }

    // ── All failure checks ──
    if (locked.offer_status !== 'PENDING') {
      await client.query('ROLLBACK');
      throw createError(409, 'OFFER_EXPIRED', 'This offer has expired or was already processed');
    }
    if (new Date(locked.expires_at) <= new Date()) {
      await client.query('ROLLBACK');
      throw createError(409, 'OFFER_EXPIRED', 'This offer has expired');
    }
    if (locked.status !== 'READY' || locked.rider_id !== null) {
      await client.query('ROLLBACK');
      throw createError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available for assignment');
    }
    if (locked.active_count >= locked.capacity) {
      await client.query('ROLLBACK');
      throw createError(409, 'RIDER_AT_CAPACITY', 'Rider has reached maximum capacity');
    }

    const { rows: assignedOrders } = await client.query(
      `SELECT id, pickup_lat, pickup_lng, drop_lat, drop_lng
       FROM orders
       WHERE rider_id = $1 AND id <> $2
         AND status IN ('READY', 'PICKED_UP')`,
      [riderId, locked.id]
    );
    if (!canAddToBatch(assignedOrders, locked)) {
      await client.query('ROLLBACK');
      throw createError(409, 'BATCH_INCOMPATIBLE',
        "This order cannot be batched with the rider's current order");
    }

    const { rows: updatedOrder } = await client.query(
      `WITH
         accepted_offer AS (
           UPDATE offers SET status = 'ACCEPTED'
           WHERE id = $1 AND status = 'PENDING'
           RETURNING order_id
         ),
         expired_offers AS (
           UPDATE offers SET status = 'EXPIRED'
           WHERE order_id = (SELECT order_id FROM accepted_offer)
             AND id != $1 AND status = 'PENDING'
           RETURNING id
         ),
         assigned_order AS (
           UPDATE orders SET rider_id = $2, updated_at = now()
           WHERE id = $3 AND status = 'READY' AND rider_id IS NULL
           RETURNING *
         ),
         updated_rider AS (
           UPDATE riders SET active_count = active_count + 1
           WHERE id = $2 AND active_count < capacity
             AND EXISTS (SELECT 1 FROM assigned_order)
           RETURNING id
         ),
         logged_event AS (
           INSERT INTO order_events (order_id, event, actor_id, data)
           SELECT assigned_order.id, 'RIDER_ASSIGNED', $2, $4
           FROM assigned_order
           JOIN updated_rider ON updated_rider.id = $2
           RETURNING order_id
         )
       SELECT assigned_order.*
       FROM assigned_order
       JOIN logged_event ON logged_event.order_id = assigned_order.id`,
      [offerId, riderId, locked.id, JSON.stringify({ offer_id: offerId })]
    );
    if (!updatedOrder.length) {
      await client.query('ROLLBACK');
      throw createError(409, 'ORDER_UNAVAILABLE',
        'Order or rider capacity changed before the offer could be accepted');
    }

    await client.query('COMMIT');

    // Redis cleanup (not a DB round-trip)
    await removeCachedRiderOffer(riderId, offerId, locked.id);
    await removeFromDispatchSet(locked.id);
    triggerDispatch('offer accepted');

    return updatedOrder[0];

  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

async function declineOffer(offerId, riderId) {
  const client = await db.connect();
  let declined;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `WITH order_lock AS MATERIALIZED (
         SELECT o.id, o.status AS order_status, o.rider_id AS order_rider_id,
                f.rider_id AS offer_rider_id, f.status AS offer_status,
                f.expires_at, f.dispatch_round
         FROM offers f
         JOIN orders o ON o.id = f.order_id
         WHERE f.id = $1
         FOR UPDATE OF o
       ),
       rider_lock AS MATERIALIZED (
         SELECT r.id
         FROM riders r
         WHERE r.id = $2
           AND EXISTS (SELECT 1 FROM order_lock)
         FOR UPDATE
       ),
       offer_lock AS MATERIALIZED (
         SELECT f.id
         FROM offers f
         WHERE f.id = $1
           AND EXISTS (SELECT 1 FROM order_lock)
           AND EXISTS (SELECT 1 FROM rider_lock)
         FOR UPDATE
       )
       SELECT order_lock.*,
              rider_lock.id AS locked_rider_id,
              offer_lock.id AS locked_offer_id
       FROM order_lock
       JOIN rider_lock ON rider_lock.id = $2
       JOIN offer_lock ON offer_lock.id = $1`,
      [offerId, riderId]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      throw createError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }

    const locked = rows[0];
    if (locked.offer_rider_id !== riderId) {
      await client.query('ROLLBACK');
      throw createError(403, 'FORBIDDEN', 'This offer does not belong to you');
    }
    if (
      locked.offer_status !== 'PENDING' ||
      new Date(locked.expires_at) <= new Date() ||
      locked.order_status !== 'READY' ||
      locked.order_rider_id !== null
    ) {
      await client.query('ROLLBACK');
      throw createError(409, 'OFFER_UNAVAILABLE', 'This offer can no longer be declined');
    }

    const { rows: updated } = await client.query(
      `UPDATE offers SET status = 'REJECTED'
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id, order_id`,
      [offerId]
    );
    if (!updated.length) {
      await client.query('ROLLBACK');
      throw createError(409, 'OFFER_UNAVAILABLE', 'This offer can no longer be declined');
    }
    await client.query(
      `INSERT INTO order_events (order_id, event, actor_id, data)
       VALUES ($1, 'OFFER_DECLINED', $2, $3)`,
      [updated[0].order_id, riderId, JSON.stringify({ offer_id: offerId })]
    );
    await client.query('COMMIT');
    declined = {
      offerId: updated[0].id,
      orderId: updated[0].order_id,
      attemptRound: locked.dispatch_round,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }

  await removeCachedRiderOffer(riderId, declined.offerId, declined.orderId);
  await addToDispatchSet(declined.orderId, declined.attemptRound);
  triggerDispatch('offer declined');
  return {
    offer_id: declined.offerId,
    order_id: declined.orderId,
    status: 'REJECTED',
  };
}

module.exports = {
  tryCreateOffer,
  acceptOffer,
  declineOffer,
  addToDispatchSet,
  advanceDispatchRound,
  removeFromDispatchSet,
  getDispatchPending,
  rebuildDispatchSet,
  PENDING_DISPATCH_KEY,
  DISPATCH_ROUNDS_KEY,
};

'use strict';

const crypto = require('crypto');
const db = require('../../db/index');
const { createError } = require('../../middleware/errorHandler');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function hashBody(body) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex');
}

function calcTotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

/**
 * Format an order row for API responses.
 * Spec: id, status, total at the top level (not wrapped).
 */
function formatOrder(row) {
  return {
    id:             row.id,
    status:         row.status,
    total:          parseFloat(row.total),
    payment_status: row.payment_status,
    restaurant_id:  row.restaurant_id,
    customer_id:    row.customer_id,
    rider_id:       row.rider_id ?? null,
    items:          row.items,
    pickup_lat:     row.pickup_lat ? parseFloat(row.pickup_lat) : null,
    pickup_lng:     row.pickup_lng ? parseFloat(row.pickup_lng) : null,
    drop_lat:       parseFloat(row.drop_lat),
    drop_lng:       parseFloat(row.drop_lng),
    created_at:     row.created_at,
    updated_at:     row.updated_at,
  };
}

// ─── Create order (idempotent) ────────────────────────────────────────────────

/**
 * Create an order with idempotency.
 *
 * Algorithm (all in ONE transaction):
 *  1. Compute body hash.
 *  2. INSERT idempotency_keys ON CONFLICT DO NOTHING.
 *  3. If 0 rows inserted → key exists:
 *       - Same hash → return saved response (200).
 *       - Different hash → 422.
 *  4. If 1 row inserted → new key:
 *       - Look up restaurant to get pickup location.
 *       - Resolve drop location (body or customer's saved lat/lng).
 *       - Insert order, insert order_event.
 *       - UPDATE idempotency_keys with the saved response.
 *       - Return 201.
 */
async function createOrder(customerId, idempotencyKey, body) {
  const { items } = body;
  const restaurantId = body.restaurant_id || body.restaurantId;
  const total = calcTotal(items);
  const bodyHash = hashBody(body);

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // 1. Try to insert the idempotency key
    const ikInsert = await client.query(
      `INSERT INTO idempotency_keys (customer_id, key, body_hash, response, status_code)
       VALUES ($1, $2, $3, '{}', 201)
       ON CONFLICT (customer_id, key) DO NOTHING
       RETURNING id`,
      [customerId, idempotencyKey, bodyHash]
    );

    if (ikInsert.rowCount === 0) {
      // Key already exists — check hash
      const existing = await client.query(
        `SELECT body_hash, response, status_code
         FROM idempotency_keys
         WHERE customer_id = $1 AND key = $2`,
        [customerId, idempotencyKey]
      );
      await client.query('ROLLBACK');

      const rec = existing.rows[0];
      if (rec.body_hash !== bodyHash) {
        throw createError(422, 'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request body');
      }
      // Same body — return cached response
      return { order: rec.response, statusCode: rec.status_code, cached: true };
    }

    // 2. New key — validate restaurant exists and get its location
    const restResult = await client.query(
      `SELECT id, lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`,
      [restaurantId]
    );
    if (restResult.rows.length === 0) {
      await client.query('ROLLBACK');
      throw createError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }
    const restaurant = restResult.rows[0];

    // 3. Resolve drop location
    let dropLat = body.drop?.lat;
    let dropLng = body.drop?.lng;

    if (dropLat == null || dropLng == null) {
      // Fall back to customer's saved location
      const custResult = await client.query(
        'SELECT lat, lng FROM users WHERE id = $1',
        [customerId]
      );
      const cust = custResult.rows[0];
      if (!cust?.lat || !cust?.lng) {
        await client.query('ROLLBACK');
        throw createError(422, 'MISSING_DROP_LOCATION',
          'No drop location provided and no saved location on account');
      }
      dropLat = parseFloat(cust.lat);
      dropLng = parseFloat(cust.lng);
    }

    // 4. Insert order
    const orderResult = await client.query(
      `INSERT INTO orders
         (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        customerId,
        restaurantId,
        JSON.stringify(items),
        total,
        restaurant.lat ? parseFloat(restaurant.lat) : null,
        restaurant.lng ? parseFloat(restaurant.lng) : null,
        dropLat,
        dropLng,
      ]
    );
    const order = formatOrder(orderResult.rows[0]);

    // 5. Log order_event
    await client.query(
      `INSERT INTO order_events (order_id, event, actor_id, data)
       VALUES ($1, 'PLACED', $2, $3)`,
      [order.id, customerId, JSON.stringify({ total })]
    );

    // 6. Save response in idempotency_keys
    await client.query(
      `UPDATE idempotency_keys
       SET response = $1, status_code = 201
       WHERE customer_id = $2 AND key = $3`,
      [JSON.stringify(order), customerId, idempotencyKey]
    );

    await client.query('COMMIT');
    return { order, statusCode: 201, cached: false };

  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

// ─── Get order ────────────────────────────────────────────────────────────────

async function getOrder(orderId) {
  const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (rows.length === 0) {
    throw createError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  return formatOrder(rows[0]);
}

// ─── State machine ────────────────────────────────────────────────────────────

/**
 * Valid transitions map.
 * Value is an array of roles that may perform the transition.
 * Special value 'assigned_rider' means only the rider whose id = order.rider_id.
 */
const TRANSITIONS = {
  PLACED: {
    ACCEPTED: ['restaurant'],   // only if payment_status = 'PAID'
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY:     ['restaurant'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['assigned_rider'],
    CANCELLED: ['admin'],
  },
  PICKED_UP: {
    DELIVERED: ['assigned_rider'],
    // CANCELLED never allowed from PICKED_UP
  },
  DELIVERED:  {},
  CANCELLED:  {},
};

async function updateOrderReady(orderId, actor, onStatusCommitted) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `WITH locked AS MATERIALIZED (
         SELECT * FROM orders WHERE id = $1 FOR UPDATE
       ),
       updated AS (
         UPDATE orders o
         SET status = 'READY', updated_at = now()
         FROM locked l
         WHERE o.id = l.id
           AND l.status = 'ACCEPTED'
           AND $2 = 'restaurant'
           AND l.restaurant_id = $3
         RETURNING o.*
       ),
       logged AS (
         INSERT INTO order_events (order_id, event, actor_id, data)
         SELECT id, 'READY', $3, $4
         FROM updated
         RETURNING order_id
       )
       SELECT locked.*,
              updated.status AS updated_status,
              updated.updated_at AS ready_updated_at,
              (logged.order_id IS NOT NULL) AS changed
       FROM locked
       LEFT JOIN updated ON updated.id = locked.id
       LEFT JOIN logged ON logged.order_id = locked.id`,
      [orderId, actor.role, actor.id, JSON.stringify({ from: 'ACCEPTED' })]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      throw createError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const order = rows[0];
    if (!order.changed) {
      await client.query('ROLLBACK');
      const allowed = TRANSITIONS[order.status]?.READY;
      if (!allowed) {
        throw createError(409, 'INVALID_TRANSITION',
          `Cannot transition from ${order.status} to READY`);
      }
      if (!allowed.includes(actor.role)) {
        throw createError(409, 'INVALID_TRANSITION',
          `Cannot transition from ${order.status} to READY as ${actor.role}`);
      }
      if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
        throw createError(403, 'FORBIDDEN', 'You do not own this order');
      }
      throw createError(409, 'INVALID_TRANSITION',
        `Cannot transition from ${order.status} to READY`);
    }

    await client.query('COMMIT');
    const updatedOrder = formatOrder({
      ...order,
      status: order.updated_status,
      updated_at: order.ready_updated_at,
    });
    if (typeof onStatusCommitted === 'function') {
      Promise.resolve(onStatusCommitted(orderId, 'READY', [])).catch((err) => {
        console.error('Dispatch status handling failed for order', orderId, err.message);
      });
    }
    return updatedOrder;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Advance an order's status.
 * Runs inside a transaction with SELECT ... FOR UPDATE.
 * Returns the updated order.
 * Calls onStatusCommitted(orderId, status) after commit for dispatch cleanup.
 */
async function updateOrderStatus(orderId, newStatus, actor, onStatusCommitted) {
  if (newStatus === 'READY') {
    return updateOrderReady(orderId, actor, onStatusCommitted);
  }

  const client = await db.connect();
  let expiredOffers = [];
  try {
    await client.query('BEGIN');

    // Lock the order row
    const { rows } = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      throw createError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const order = rows[0];
    const currentStatus = order.status;

    // Check transition is defined at all (regardless of actor)
    const allowed = TRANSITIONS[currentStatus]?.[newStatus];
    if (!allowed) {
      await client.query('ROLLBACK');
      throw createError(409, 'INVALID_TRANSITION',
        `Cannot transition from ${currentStatus} to ${newStatus}`);
    }

    // Check this specific actor's role is permitted for this transition.
    // assigned_rider is a special value meaning only the rider whose id = order.rider_id.
    const rolePermitted =
      allowed.includes(actor.role) ||
      (allowed.includes('assigned_rider') && actor.role === 'rider');

    if (!rolePermitted) {
      // The transition exists but not for this role → 409 (not a 403)
      await client.query('ROLLBACK');
      throw createError(409, 'INVALID_TRANSITION',
        `Cannot transition from ${currentStatus} to ${newStatus} as ${actor.role}`);
    }

    // Extra rule: PLACED → ACCEPTED requires payment_status = 'PAID'
    if (currentStatus === 'PLACED' && newStatus === 'ACCEPTED') {
      if (order.payment_status !== 'PAID') {
        await client.query('ROLLBACK');
        throw createError(409, 'PAYMENT_REQUIRED',
          'Order cannot be accepted until payment is confirmed');
      }
    }

    // Extra rule: restaurant must own the order
    if (actor.role === 'restaurant' && allowed.includes('restaurant') &&
        order.restaurant_id !== actor.id) {
      await client.query('ROLLBACK');
      throw createError(403, 'FORBIDDEN', 'You do not own this order');
    }

    // Customers may cancel only orders they own.
    if (newStatus === 'CANCELLED' && actor.role === 'customer' &&
        actor.id !== order.customer_id) {
      await client.query('ROLLBACK');
      throw createError(403, 'FORBIDDEN', 'You do not own this order');
    }

    // Rider actions require the rider assigned to this order.
    if (['PICKED_UP', 'DELIVERED'].includes(newStatus) &&
        actor.id !== order.rider_id) {
      await client.query('ROLLBACK');
      const action = newStatus === 'PICKED_UP' ? 'pick up' : 'deliver';
      throw createError(403, 'FORBIDDEN',
        `Only the assigned rider can ${action} this order`);
    }

    // Update order
    const updated = await client.query(
      `UPDATE orders SET status = $1, updated_at = now()
       WHERE id = $2 RETURNING *`,
      [newStatus, orderId]
    );
    const updatedOrder = formatOrder(updated.rows[0]);

    // Log event
    await client.query(
      `INSERT INTO order_events (order_id, event, actor_id, data)
       VALUES ($1, $2, $3, $4)`,
      [orderId, newStatus, actor.id, JSON.stringify({ from: currentStatus })]
    );

    if (newStatus === 'DELIVERED' || newStatus === 'CANCELLED') {
      if (order.rider_id) {
        const released = await client.query(
          `UPDATE riders
           SET active_count = active_count - 1
           WHERE id = $1 AND active_count > 0
           RETURNING id`,
          [order.rider_id]
        );
        if (released.rowCount !== 1) {
          throw new Error(`Rider capacity is inconsistent for order ${orderId}`);
        }
      }

      // Pending offers must expire even when cancellation happens before
      // any rider accepts and the order has no assigned rider.
      const expiredResult = await client.query(
        `UPDATE offers SET status = 'EXPIRED'
         WHERE order_id = $1 AND status = 'PENDING'
         RETURNING id, rider_id`,
        [orderId]
      );
      expiredOffers = expiredResult.rows || [];
    }

    await client.query('COMMIT');

    // Dispatch work is enqueued only after commit; the BullMQ worker performs it.
    if (typeof onStatusCommitted === 'function' &&
        ['READY', 'DELIVERED', 'CANCELLED'].includes(newStatus)) {
      Promise.resolve(onStatusCommitted(orderId, newStatus, expiredOffers)).catch((err) => {
        console.error('Dispatch status handling failed for order', orderId, err.message);
      });
    }

    return updatedOrder;

  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { createOrder, getOrder, updateOrderStatus, formatOrder };

'use strict';

const crypto = require('crypto');
const db = require('../../db/index');
const { createError } = require('../../middleware/errorHandler');

const WEBHOOK_TOLERANCE_SECONDS = 300; // ±5 minutes

/**
 * Verify the X-Signature header.
 *
 * Header format:  t=<unix_seconds>,v1=<hex_hmac>
 * HMAC input:     "<t>.<rawBody>"   (string, NOT parsed JSON)
 * Algorithm:      HMAC-SHA256
 * Secret:         WEBHOOK_SECRET env var
 *
 * Returns { t, v1 } if valid.
 * Throws 401 operational error if invalid or missing.
 */
function verifySignature(signatureHeader, rawBody, secret) {
  if (!signatureHeader) {
    throw createError(401, 'MISSING_SIGNATURE', 'X-Signature header is required');
  }

  // Parse "t=...,v1=..."
  const parts = {};
  for (const part of signatureHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    parts[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }

  const { t, v1 } = parts;
  if (!t || !v1) {
    throw createError(401, 'INVALID_SIGNATURE', 'X-Signature must contain t= and v1= fields');
  }

  // Check timestamp tolerance
  const tNum = parseInt(t, 10);
  if (isNaN(tNum)) {
    throw createError(401, 'INVALID_SIGNATURE', 'Timestamp in X-Signature is not a number');
  }
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - tNum) > WEBHOOK_TOLERANCE_SECONDS) {
    throw createError(401, 'SIGNATURE_EXPIRED',
      `Timestamp is outside the ${WEBHOOK_TOLERANCE_SECONDS}s tolerance window`);
  }

  // Compute expected HMAC
  const payload = `${t}.${rawBody.toString()}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  // Constant-time comparison — prevents timing attacks
  const expectedBuf = Buffer.from(expected, 'hex');
  const receivedBuf = Buffer.from(v1, 'hex');

  // Buffers must be the same length for timingSafeEqual
  if (expectedBuf.length !== receivedBuf.length) {
    throw createError(401, 'INVALID_SIGNATURE', 'Signature verification failed');
  }

  if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    throw createError(401, 'INVALID_SIGNATURE', 'Signature verification failed');
  }

  return { t: tNum, v1 };
}

/**
 * Process a payment.succeeded webhook event.
 *
 * Steps (all in ONE transaction):
 *  1. INSERT into webhook_events (event_id PRIMARY KEY) ON CONFLICT DO NOTHING.
 *  2. If 0 rows inserted → duplicate event → return { duplicate: true }.
 *  3. Fetch the order; verify amount === order.total.
 *  4. SET payment_status = 'PAID' on the order.
 *  5. INSERT order_event log entry.
 *  6. COMMIT.
 *
 * @param {string} eventId   - The provider's event id (idempotency key)
 * @param {string} orderId
 * @param {number} amount    - Must equal order.total exactly
 */
async function processPayment(eventId, orderId, amount) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // 1. Verify the order exists (prevents FK violation on webhook_events insert)
    const orderCheck = await client.query(
      'SELECT id, total, payment_status FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      throw createError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    const order = orderCheck.rows[0];

    // 2. Claim the event — idempotency key is event_id PRIMARY KEY
    const ins = await client.query(
      `INSERT INTO webhook_events (event_id, order_id, amount)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, orderId, amount]
    );

    if (ins.rowCount === 0) {
      // Duplicate event — nothing changed, return idempotent response
      await client.query('ROLLBACK');
      return { duplicate: true };
    }

    // 3. Amount must equal order total (numeric equality within floating-point rounding)
    const orderTotal = parseFloat(order.total);
    const paidAmount = parseFloat(amount);
    if (Math.abs(orderTotal - paidAmount) > 0.001) {
      await client.query('ROLLBACK');
      throw createError(422, 'AMOUNT_MISMATCH',
        `Payment amount ${paidAmount} does not match order total ${orderTotal}`);
    }

    // 4. Mark order PAID (guard makes this safe to call twice)
    if (order.payment_status !== 'PAID') {
      await client.query(
        `UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = $1`,
        [orderId]
      );

      // 5. Log the event
      await client.query(
        `INSERT INTO order_events (order_id, event, actor_id, data)
         VALUES ($1, 'PAYMENT_RECEIVED', NULL, $2)`,
        [orderId, JSON.stringify({ event_id: eventId, amount: paidAmount })]
      );
    }

    await client.query('COMMIT');
    return { duplicate: false };

  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { verifySignature, processPayment };

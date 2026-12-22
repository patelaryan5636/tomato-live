'use strict';

const express = require('express');
const env = require('../../config/env');
const { createError } = require('../../middleware/errorHandler');
const { verifySignature, processPayment } = require('./service');

const router = express.Router();

/**
 * POST /api/payments/webhook
 *
 * IMPORTANT: This route must receive the RAW body for HMAC verification.
 * The global express.json() middleware stores req.rawBody via its verify callback,
 * so we do NOT need a separate raw-body-parser here — req.rawBody is already set.
 *
 * Body: { id, type, data: { order_id, amount } }
 * Header: X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<rawBody>")>
 */
router.post('/webhook', async (req, res, next) => {
  try {
    // 1. Verify signature (throws 401 on failure)
    verifySignature(
      req.headers['x-signature'],
      req.rawBody,            // set by express.json verify callback in app.js
      env.WEBHOOK_SECRET
    );

    // 2. Parse body (already parsed by express.json)
    const { id: eventId, type, data } = req.body;

    if (!eventId || !type || !data?.order_id || data?.amount == null) {
      return next(createError(400, 'INVALID_PAYLOAD',
        'Webhook body must have id, type, and data.{order_id,amount}'));
    }

    // We only handle payment.succeeded; other types are acknowledged but ignored
    if (type !== 'payment.succeeded') {
      return res.json({ received: true, duplicate: false });
    }

    const { order_id: orderId, amount } = data;

    // 3. Process payment (idempotent)
    const result = await processPayment(eventId, orderId, amount);

    res.json({ received: true, duplicate: result.duplicate });

  } catch (err) {
    next(err);
  }
});

module.exports = router;

'use strict';

const express = require('express');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { createError } = require('../../middleware/errorHandler');
const validateUuidParam = require('../../middleware/validateUuidParam');
const { createOrderSchema, updateStatusSchema } = require('./schema');
const { createOrder, getOrder, updateOrderStatus } = require('./service');
const { addToDispatchSet, removeFromDispatchSet } = require('../dispatch/service');
const { triggerDispatch } = require('../dispatch/scheduler');
const { removeCachedRiderOffer } = require('../riders/offerCache');
const { publishOrderEvent } = require('../tracking/pubsub');

const router = express.Router();

router.param('id', validateUuidParam);

// All order routes require authentication
router.use(authenticate);

// ─── POST /api/orders ─────────────────────────────────────────────────────────
router.post('/', requireRole('customer'), async (req, res, next) => {
  try {
    const idempotencyKey = req.headers['idempotency-key'];
    if (!idempotencyKey || idempotencyKey.trim() === '') {
      return next(createError(400, 'MISSING_IDEMPOTENCY_KEY',
        'Idempotency-Key header is required'));
    }

    const body = createOrderSchema.parse(req.body);
    const { order, statusCode, cached } = await createOrder(
      req.user.id,
      idempotencyKey.trim(),
      body
    );

    res.status(cached ? 200 : 201).json(order);
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/orders/:id ──────────────────────────────────────────────────────
router.get('/:id', async (req, res, next) => {
  try {
    const order = await getOrder(req.params.id);

    // Only customer, owning restaurant, assigned rider, or admin may view
    const u = req.user;
    const allowed =
      u.role === 'admin' ||
      u.id === order.customer_id ||
      u.id === order.restaurant_id ||
      (u.role === 'rider' && u.id === order.rider_id);

    if (!allowed) {
      return next(createError(403, 'FORBIDDEN', 'You do not have access to this order'));
    }

    res.json(order);
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/orders/:id/status ─────────────────────────────────────────────
router.post('/:id/status', async (req, res, next) => {
  try {
    const { status: newStatus } = updateStatusSchema.parse(req.body);

    // Queue dispatch only after the status transaction commits. The worker
    // performs dispatch; HTTP requests never do.
    const onStatusCommitted = async (orderId, status, expiredOffers = []) => {
      try {
        if (status === 'READY') {
          await addToDispatchSet(orderId);
          triggerDispatch('order became ready');
        } else {
          await removeFromDispatchSet(orderId);
          await Promise.all(expiredOffers.map((offer) =>
            removeCachedRiderOffer(offer.rider_id, offer.id, orderId)
          ));
          triggerDispatch(status === 'DELIVERED'
            ? 'rider capacity freed'
            : 'order cancelled');
        }
      } catch (err) {
        console.error('Dispatch status handling failed for order', orderId, err.message);
      }
    };

    const updated = await updateOrderStatus(
      req.params.id,
      newStatus,
      req.user,
      onStatusCommitted
    );

    publishOrderEvent(req.params.id, {
      type: 'status',
      status: updated.status,
      rider_id: updated.rider_id,
      updated_at: updated.updated_at,
    }).catch((err) => {
      console.error('Tracking status publish failed for order', req.params.id, err.message);
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

module.exports = router;

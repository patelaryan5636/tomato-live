'use strict';

const express = require('express');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { createError } = require('../../middleware/errorHandler');
const { createOrderSchema, updateStatusSchema } = require('./schema');
const { createOrder, getOrder, updateOrderStatus } = require('./service');

const router = express.Router();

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

    // onDispatch is a no-op stub until P4 wires the real queue
    const onDispatch = async (orderId) => {
      // Will be replaced in P4 with: await enqueueDispatch(orderId)
      console.log(`[stub] dispatch enqueued for order ${orderId}`);
    };

    const updated = await updateOrderStatus(
      req.params.id,
      newStatus,
      req.user,
      onDispatch
    );

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

module.exports = router;

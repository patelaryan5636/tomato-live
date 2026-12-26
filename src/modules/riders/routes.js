'use strict';

const express = require('express');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { createError } = require('../../middleware/errorHandler');
const validateUuidParam = require('../../middleware/validateUuidParam');
const { requestTiming } = require('../../metrics/runtime');
const { locationSchema } = require('./schema');
const { setLocation } = require('./location');
const { acceptOffer, declineOffer } = require('../dispatch/service');
const { formatOrder } = require('../orders/service');
const { publishOrderEvent } = require('../tracking/pubsub');
const { getCachedRiderOffers } = require('./offerCache');

const router = express.Router();

router.param('id', validateUuidParam);
router.param('offerId', validateUuidParam);

// All rider routes require authentication
router.use(authenticate);

// ─── POST /api/riders/:id/location ───────────────────────────────────────────
// A rider may only update their OWN location.
// Writes to Redis GEO and last-seen only — zero Postgres writes.
router.post('/:id/location', requestTiming('location_request_ms'), requireRole('rider'), async (req, res, next) => {
  try {
    // Ownership: the token's subject must match the URL param
    if (req.user.id !== req.params.id) {
      return next(createError(403, 'FORBIDDEN',
        'A rider can only update their own location'));
    }

    const { lat, lng } = locationSchema.parse(req.body);

    await setLocation(req.params.id, lat, lng);

    // 204 No Content — fastest response, nothing to return
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/riders/:id/offers ──────────────────────────────────────────────
// Returns pending, unexpired offers for the rider.
// Spec exact shape: {"offers":[{"offer_id","order_id"}]}
// Allowed: the rider themselves or admin.
router.get('/:id/offers', requestTiming('offers_request_ms'), async (req, res, next) => {
  try {
    const { id: riderId } = req.params;

    // Only the rider or an admin may view offers
    if (req.user.role !== 'admin' && req.user.id !== riderId) {
      return next(createError(403, 'FORBIDDEN',
        'You can only view your own offers'));
    }

    const offers = await getCachedRiderOffers(riderId);
    res.json({ offers });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/offers/:offerId/decline', requireRole('rider'), async (req, res, next) => {
  try {
    const { id: riderId, offerId } = req.params;
    if (req.user.id !== riderId) {
      return next(createError(403, 'FORBIDDEN', 'You can only decline your own offers'));
    }

    res.json(await declineOffer(offerId, riderId));
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/riders/:id/offers/:offerId/accept ─────────────────────────────
// Accept a dispatch offer. Lock order → rider → offer (spec order).
// Returns the updated order object.
router.post('/:id/offers/:offerId/accept', requireRole('rider'), async (req, res, next) => {
  try {
    const { id: riderId, offerId } = req.params;

    // Only the rider whose token matches the URL param
    if (req.user.id !== riderId) {
      return next(createError(403, 'FORBIDDEN', 'You can only accept your own offers'));
    }

    const updatedOrderRow = await acceptOffer(offerId, riderId);
    const updatedOrder = formatOrder(updatedOrderRow);
    publishOrderEvent(updatedOrder.id, {
      type: 'status',
      status: updatedOrder.status,
      rider_id: updatedOrder.rider_id,
      updated_at: updatedOrder.updated_at,
    }).catch((err) => {
      console.error('Tracking assignment publish failed for order', updatedOrder.id, err.message);
    });
    res.json(updatedOrder);
  } catch (err) {
    next(err);
  }
});

module.exports = router;

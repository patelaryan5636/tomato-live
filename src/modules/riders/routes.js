'use strict';

const express = require('express');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { createError } = require('../../middleware/errorHandler');
const { locationSchema } = require('./schema');
const { setLocation } = require('./location');
const db = require('../../db/index');

const router = express.Router();

// All rider routes require authentication
router.use(authenticate);

// ─── POST /api/riders/:id/location ───────────────────────────────────────────
// A rider may only update their OWN location.
// Writes to Redis GEO and last-seen only — zero Postgres writes.
router.post('/:id/location', requireRole('rider'), async (req, res, next) => {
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
router.get('/:id/offers', async (req, res, next) => {
  try {
    const { id: riderId } = req.params;

    // Only the rider or an admin may view offers
    if (req.user.role !== 'admin' && req.user.id !== riderId) {
      return next(createError(403, 'FORBIDDEN',
        'You can only view your own offers'));
    }

    const { rows } = await db.query(
      `SELECT id AS offer_id, order_id
       FROM offers
       WHERE rider_id  = $1
         AND status    = 'PENDING'
         AND expires_at > now()
       ORDER BY created_at ASC`,
      [riderId]
    );

    res.json({ offers: rows });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/riders/:id/offers/:offerId/accept ──────────────────────────────
// Phase 6 (dispatch) implements this.  Return 501 until then.
router.post('/:id/offers/:offerId/accept', (_req, res, next) => {
  next(createError(501, 'NOT_IMPLEMENTED',
    'Offer acceptance is not yet implemented — coming in dispatch phase'));
});

module.exports = router;

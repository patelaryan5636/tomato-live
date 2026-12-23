'use strict';

const express = require('express');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { getDelayReport } = require('./service');
const { getSurgeState } = require('../dispatch/bonus');

const router = express.Router();

router.get('/delays', authenticate, requireRole('admin'), async (_req, res, next) => {
  try {
    res.json(await getDelayReport());
  } catch (err) {
    next(err);
  }
});

router.get('/bonus-status', authenticate, requireRole('admin'), async (_req, res, next) => {
  try {
    const surge = await getSurgeState();
    res.json({
      features: {
        rate_limiting: true,
        surge_aware_assignment: true,
        batching: true,
      },
      surge_level: surge.level,
      surge,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

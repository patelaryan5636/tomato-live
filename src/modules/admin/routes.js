'use strict';

const express = require('express');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { getDelayReport } = require('./service');

const router = express.Router();

router.get('/delays', authenticate, requireRole('admin'), async (_req, res, next) => {
  try {
    res.json(await getDelayReport());
  } catch (err) {
    next(err);
  }
});

module.exports = router;

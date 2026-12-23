'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { askSchema } = require('./schema');
const { answerOrderQuestion } = require('./service');
const rateLimitHandler = require('../../middleware/rateLimitHandler');

const router = express.Router();

const supportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

router.post(
  '/ask',
  supportLimiter,
  authenticate,
  requireRole('customer'),
  async (req, res, next) => {
    try {
      const { order_id: orderId, question } = askSchema.parse(req.body);
      const result = await answerOrderQuestion(req.user.id, orderId, question);
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;

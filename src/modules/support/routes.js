'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { askSchema } = require('./schema');
const { answerOrderQuestion } = require('./service');

const router = express.Router();

const supportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests, please try again later',
        details: [],
      },
    });
  },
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

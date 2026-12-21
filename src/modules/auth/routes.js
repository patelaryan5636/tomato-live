'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { registerSchema, loginSchema } = require('./schema');
const { register, login } = require('./service');

const router = express.Router();

// Rate limit ONLY on auth endpoints — 20 req/15 min per IP
// The spec says: "Rate limit ONLY login, register and support/ask"
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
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

// POST /api/auth/register
router.post('/register', authLimiter, async (req, res, next) => {
  try {
    const data = registerSchema.parse(req.body);
    const result = await register(data);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/login
router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const data = loginSchema.parse(req.body);
    const result = await login(data.email, data.password);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;

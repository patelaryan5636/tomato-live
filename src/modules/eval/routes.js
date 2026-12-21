'use strict';

const express = require('express');
const { evalActorsSchema } = require('./schema');
const { seedActors } = require('./service');

const router = express.Router();

// POST /api/eval/actors
// No auth required — gated by ENABLE_EVAL env flag in app.js
router.post('/actors', async (req, res, next) => {
  try {
    const data = evalActorsSchema.parse(req.body);
    const result = await seedActors(data);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;

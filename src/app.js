'use strict';

const express = require('express');
const morgan = require('morgan');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');

const { errorHandler } = require('./middleware/errorHandler');
const notFound = require('./middleware/notFound');
const env = require('./config/env');

const app = express();

// ─── Trust proxy ──────────────────────────────────────────────────────────────
// Render (and most PaaS) puts a load-balancer in front of every web service.
// Without this, req.ip is always the proxy's internal IP, so rate-limit treats
// every user as the same client and one person can exhaust the limit for all.
// '1' means: trust exactly one proxy hop (the Render load-balancer).
app.set('trust proxy', 1);

// ─── Request logging ──────────────────────────────────────────────────────────
app.use(morgan(
  env.NODE_ENV === 'production' ? 'tiny' : 'dev',
  env.NODE_ENV === 'production'
    ? { skip: (_req, res) => res.statusCode < 400 }
    : undefined
));

// ─── Body parsing ─────────────────────────────────────────────────────────────
// NOTE: /api/payments/webhook uses raw body – that router must register its own
// raw parser BEFORE this global json parser is applied to it.
app.use(
  express.json({
    // Store raw body for the webhook route verification
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: false }));

// ─── Health (no DB) ───────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// ─── OpenAPI / Swagger UI ─────────────────────────────────────────────────────
const swaggerDoc = YAML.load(path.join(__dirname, '../docs/openapi.yaml'));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerDoc));

// Demo page for the tracking SSE endpoint
app.use(express.static(path.join(__dirname, '../public')));

// ─── API routes ───────────────────────────────────────────────────────────────
// Phase 1 (P1): auth
app.use('/api/auth', require('./modules/auth/routes'));

// Phase 2: orders (P2)
app.use('/api/orders', require('./modules/orders/routes'));

// Phase 3: riders (P3) — locations, offers, accept
app.use('/api/riders', require('./modules/riders/routes'));

// Phase 7: order tracking SSE (P5)
app.use('/api/orders', require('./modules/tracking/routes'));

// Phase 6: payments webhook (P6)
app.use('/api/payments', require('./modules/payments/routes'));

// Phase 8: AI support (P8)
app.use('/api/support', require('./modules/support/routes'));

// Phase 1 (P1): eval hook – gated by ENABLE_EVAL
if (env.ENABLE_EVAL) {
  app.use('/api/eval', require('./modules/eval/routes'));
}

// Phase 9: admin operations (P9)
app.use('/api/admin', require('./modules/admin/routes'));

// ─── 404 and error handlers ───────────────────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

module.exports = app;

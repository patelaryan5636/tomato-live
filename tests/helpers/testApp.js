'use strict';

/**
 * Returns the Express app for integration tests.
 *
 * Call testDb.setup() BEFORE calling getApp() so the db module is already
 * pointing at the test schema when routes load.
 *
 * Because Node caches modules, getApp() returns the same singleton app every
 * time within a test suite — that's intentional.
 */

function getApp() {
  // app.js is already in the module cache if setup() ran first.
  // We build a minimal app that mirrors app.js but without morgan noise.
  const express = require('express');
  const { errorHandler } = require('../../src/middleware/errorHandler');
  const notFound = require('../../src/middleware/notFound');

  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use(express.urlencoded({ extended: false }));

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  app.use('/api/auth', require('../../src/modules/auth/routes'));
  app.use('/api/eval', require('../../src/modules/eval/routes'));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = { getApp };

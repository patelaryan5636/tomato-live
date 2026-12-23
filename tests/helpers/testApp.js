'use strict';

/**
 * Returns the Express app for integration tests.
 * Call testDb.setup() BEFORE this so the db module points at the test schema.
 */
function getApp() {
  const express = require('express');
  const path = require('path');
  const swaggerUi = require('swagger-ui-express');
  const YAML = require('yamljs');
  const { errorHandler } = require('../../src/middleware/errorHandler');
  const notFound = require('../../src/middleware/notFound');

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use(express.urlencoded({ extended: false }));
  app.use(express.static(path.join(__dirname, '../../public')));

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  const swaggerDoc = YAML.load(path.join(__dirname, '../../docs/openapi.yaml'));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerDoc));

  app.use('/api/auth',     require('../../src/modules/auth/routes'));
  app.use('/api/orders',   require('../../src/modules/orders/routes'));
  app.use('/api/orders',   require('../../src/modules/tracking/routes'));
  app.use('/api/riders',   require('../../src/modules/riders/routes'));
  app.use('/api/payments', require('../../src/modules/payments/routes'));
  app.use('/api/support',  require('../../src/modules/support/routes'));
  app.use('/api/admin',    require('../../src/modules/admin/routes'));
  app.use('/api/eval',     require('../../src/modules/eval/routes'));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = { getApp };

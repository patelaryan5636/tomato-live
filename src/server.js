'use strict';

// Load .env before anything else
require('dotenv').config();

// Suppress the pg v8 SSL-mode cosmetic warning (Neon uses sslmode=require which
// pg treats as verify-full in a future version; we explicitly pass ssl:{} in the
// pool so this warning is irrelevant to us).
const originalEmit = process.emit.bind(process);
process.emit = function (event, warning, ...args) {
  if (
    event === 'warning' &&
    warning?.message?.includes('SSL modes')
  ) {
    return false;
  }
  return originalEmit(event, warning, ...args);
};

const env = require('./config/env');
const app = require('./app');
const runMigrations = require('./db/migrate');
const db = require('./db/index');
const redis = require('./redis/index');
const { seedAdmin } = require('./modules/auth/service');

async function start() {
  // 1. Run database migrations
  console.log('Running migrations…');
  await runMigrations();
  console.log('Migrations complete.');

  // 2. Seed admin from env (idempotent)
  await seedAdmin(env.ADMIN_EMAIL, env.ADMIN_PASSWORD);

  // 3. Start HTTP server
  const server = app.listen(env.PORT, () => {
    console.log(`🍅  Tomato Live running on port ${env.PORT} [${env.NODE_ENV}]`);
    console.log(`    Swagger UI → http://localhost:${env.PORT}/docs`);
    console.log(`    Health     → http://localhost:${env.PORT}/health`);
  });

  // 4. Graceful shutdown
  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}. Shutting down…`);
    server.close(async () => {
      await db.pool.end();
      await redis.quit();
      console.log('Clean shutdown complete.');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

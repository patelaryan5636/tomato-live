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
const { sweepOfflineRiders } = require('./modules/riders/location');
const { startWorker, stopWorker } = require('./modules/dispatch/worker');
const { startDispatchSweeper, stopDispatchSweeper } = require('./modules/dispatch/sweeper');
const { rebuildDispatchSet } = require('./modules/dispatch/service');
const { rebuildDispatchQueuedIndex } = require('./queue/index');
const { closeTrackingSubscriptions } = require('./modules/tracking/pubsub');
const runtimeMetrics = require('./metrics/runtime');

// ── Offline rider sweeper ─────────────────────────────────────────────────────
// Runs every SWEEPER_INTERVAL_MS (default 30 s in production, overridable for tests).
// IMPORTANT: sweepOfflineRiders() does NOT query Postgres — Redis only.
// This keeps Neon's free compute asleep when there is nothing else to do.
const SWEEPER_INTERVAL_MS = parseInt(process.env.SWEEPER_INTERVAL_MS, 10) || 30_000;

function startOfflineSweeper() {
  const timer = setInterval(async () => {
    try {
      const removed = await sweepOfflineRiders();
      if (removed > 0) {
        console.log(`Offline sweeper removed ${removed} rider(s)`);
      }
    } catch (err) {
      console.error('Offline sweeper error:', err.message);
    }
  }, SWEEPER_INTERVAL_MS);

  // Don't block process exit
  timer.unref();
  return timer;
}

async function start() {
  runtimeMetrics.startEventLoopMonitoring();

  // 1. Run database migrations
  console.log('Running migrations…');
  await runMigrations();
  console.log('Migrations complete.');

  // 2. Seed admin from env (idempotent)
  await seedAdmin(env.ADMIN_EMAIL, env.ADMIN_PASSWORD);

  // 3. Start offline rider sweeper (Redis only, no Postgres)
  startOfflineSweeper();
  console.log(`Offline sweeper started (interval ${SWEEPER_INTERVAL_MS} ms)`);

  // 4. Rebuild dispatch:pending set from Postgres (runs once at startup)
  await rebuildDispatchSet();
  await rebuildDispatchQueuedIndex();

  // 5. Start dispatch worker and safety-net sweeper
  startWorker();
  startDispatchSweeper();

  // 6. Start HTTP server
  const server = app.listen(env.PORT, () => {
    console.log(`🍅  Tomato Live running on port ${env.PORT} [${env.NODE_ENV}]`);
    console.log(`    Swagger UI → http://localhost:${env.PORT}/docs`);
    console.log(`    Health     → http://localhost:${env.PORT}/health`);
  });

  // 7. Graceful shutdown
  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}. Shutting down…`);
    await stopWorker();
    stopDispatchSweeper();
    runtimeMetrics.stopEventLoopMonitoring();
    server.close(async () => {
      await closeTrackingSubscriptions();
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

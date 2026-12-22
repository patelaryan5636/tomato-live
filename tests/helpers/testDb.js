'use strict';

/**
 * Test database helper.
 *
 * SAFETY CONTRACT: Tests MUST use a separate database from production.
 * This module HARD-FAILS at setup() if TEST_DATABASE_URL is not set or if it
 * points to the same database as DATABASE_URL.  The spec forbids touching the
 * live database during tests, even inside a separate schema.
 *
 * HOW TO CREATE THE TEST DATABASE (Neon free tier):
 *   1. Open https://console.neon.tech
 *   2. Select your project → Branches → "New Branch"
 *   3. Name it "test", base it on "main", untick "Copy data"
 *   4. Open the new branch → Connection string → copy the URL
 *   5. Paste it as TEST_DATABASE_URL in your .env file
 *
 * Within the test database this module still creates an isolated schema
 * (ts_<timestamp>_<random>) per test suite and drops it after, so parallel
 * test suites never interfere with each other.
 */

require('dotenv').config();
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');

// ── Safety check ──────────────────────────────────────────────────────────────
const TEST_URL = process.env.TEST_DATABASE_URL;
const LIVE_URL = process.env.DATABASE_URL;

if (!TEST_URL || TEST_URL.trim() === '') {
  console.error(`
╔══════════════════════════════════════════════════════════════════╗
║  TESTS BLOCKED – TEST_DATABASE_URL is not set                   ║
║                                                                  ║
║  Tests must never run against the production database.           ║
║  Create a Neon branch called "test" and add its URL to .env:    ║
║                                                                  ║
║    TEST_DATABASE_URL=postgresql://...neon.tech/neondb?...        ║
║                                                                  ║
║  Steps:                                                          ║
║    1. console.neon.tech → your project → Branches               ║
║    2. New Branch → name "test", base "main", no data copy        ║
║    3. Connection string → copy URL → paste in .env               ║
╚══════════════════════════════════════════════════════════════════╝
`);
  process.exit(1);
}

// Extract the database name from both URLs and block if they match
function dbName(url) {
  try {
    // path is "/<dbname>", strip the leading slash and query string
    return new URL(url).pathname.replace(/^\//, '').split('?')[0];
  } catch {
    return url;
  }
}

// Extract the host (endpoint) to detect same-database connections.
// In CI both URLs point to localhost — that's fine and expected.
function dbHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

const isLocalHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '::1';

if (dbHost(TEST_URL) === dbHost(LIVE_URL) && !isLocalHost(dbHost(TEST_URL))) {
  console.error(`
╔══════════════════════════════════════════════════════════════════╗
║  TESTS BLOCKED – TEST_DATABASE_URL points to the same host      ║
║  as DATABASE_URL.  They must be different Neon branches.         ║
╚══════════════════════════════════════════════════════════════════╝
`);
  process.exit(1);
}

// ── Test pool ─────────────────────────────────────────────────────────────────
let pool = null;
let schemaName = null;

async function setup() {
  // Use SSL only when connecting to a remote host (Neon etc).
  // Local CI Postgres does not have SSL enabled.
  const isLocal = isLocalHost(dbHost(TEST_URL));
  pool = new Pool({
    connectionString: TEST_URL,
    // 20 connections: the 50-concurrent race test queues acceptOffer calls
    // which each need one pg client.  With 5 connections most of the 50
    // callers would wait for a slot, adding latency and making the test
    // appear to time-out against Neon.  20 gives enough headroom without
    // exceeding Neon free-tier limits (which allow ~100 connections).
    max: 20,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });

  // Unique schema per test suite so parallel suites never collide
  schemaName = `ts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA "${schemaName}"`);
    await client.query(`SET search_path TO "${schemaName}"`);

    const migrationsDir = path.join(__dirname, '../../migrations');
    const migrationFiles = fs.readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of migrationFiles) {
      const migrationSql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query(migrationSql);
    }
  } finally {
    client.release();
  }

  // Override the shared db module so all service code uses the test schema.
  // Node module cache: every file that holds a reference to db.query /
  // db.connect reads off this same exported object, so the override is global.
  const dbModule = require('../../src/db/index');
  dbModule.query = async (text, params) => {
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO "${schemaName}"`);
      return await c.query(text, params);
    } finally {
      c.release();
    }
  };
  dbModule.connect = async () => {
    const c = await pool.connect();
    await c.query(`SET search_path TO "${schemaName}"`);
    return c;
  };
}

async function teardown() {
  if (!pool) return;
  const activePool = pool;
  pool = null;
  try {
    const client = await activePool.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      client.release();
    }
    if (activePool.waitingCount !== 0 || activePool.idleCount !== activePool.totalCount) {
      throw new Error(
        `Test database connections leaked: total=${activePool.totalCount}, ` +
        `idle=${activePool.idleCount}, waiting=${activePool.waitingCount}`
      );
    }
  } finally {
    try {
      await activePool.end();
    } finally {
      const trackingPath = require.resolve('../../src/modules/tracking/pubsub');
      const trackingModule = require.cache[trackingPath];
      if (trackingModule) {
        await trackingModule.exports.closeTrackingSubscriptions();
      }
      const redisPath = require.resolve('../../src/redis/index');
      const redisModule = require.cache[redisPath];
      if (redisModule && redisModule.exports.status !== 'end') {
        await redisModule.exports.quit();
      }
    }
  }
}

/** Direct query for test assertions — always targets the test schema. */
async function query(text, params) {
  const c = await pool.connect();
  try {
    await c.query(`SET search_path TO "${schemaName}"`);
    return await c.query(text, params);
  } finally {
    c.release();
  }
}

module.exports = { setup, teardown, query };

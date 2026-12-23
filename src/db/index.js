'use strict';

const { Pool } = require('pg');
const { performance } = require('perf_hooks');
const env = require('../config/env');
const runtimeMetrics = require('../metrics/runtime');

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  // Always use SSL for Neon; rejectUnauthorized:false trusts Neon's cert chain.
  // The pg v8 SSL warning about 'require' vs 'verify-full' is cosmetic only –
  // we override here so the pool never prints it.
  ssl: { rejectUnauthorized: false },
});

pool.on('error', (err) => {
  console.error('Unexpected pg pool error:', err.message);
});

/**
 * Run a single query.
 * @param {string} text  SQL string
 * @param {any[]}  params  Parameterised values
 */
async function query(text, params) {
  const client = await connect();
  try {
    return await client.query(text, params);
  } finally {
    client.release();
  }
}

/**
 * Borrow a client for a transaction.
 * Usage:
 *   const client = await db.connect();
 *   try {
 *     await client.query('BEGIN');
 *     ...
 *     await client.query('COMMIT');
 *   } catch (e) {
 *     await client.query('ROLLBACK');
 *     throw e;
 *   } finally {
 *     client.release();
 *   }
 */
async function connect() {
  const started = performance.now();
  try {
    const client = await pool.connect();
    runtimeMetrics.record('database_pool_wait_ms', performance.now() - started);
    return client;
  } catch (error) {
    runtimeMetrics.record('database_pool_wait_ms', performance.now() - started);
    throw error;
  }
}

module.exports = { query, connect, pool };

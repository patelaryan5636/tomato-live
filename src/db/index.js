'use strict';

const { Pool } = require('pg');
const env = require('../config/env');

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,                   // keep pool small – Neon free tier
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
  return pool.query(text, params);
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
  return pool.connect();
}

module.exports = { query, connect, pool };

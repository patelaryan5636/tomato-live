'use strict';

/**
 * Test database helper.
 *
 * Strategy: creates a fresh PostgreSQL schema per test suite (e.g. "ts_1234_abc"),
 * runs the full migration SQL inside it, and overrides the shared db module so
 * every service/route that calls db.query() or db.connect() hits the test schema
 * instead of public (production).
 *
 * This relies on Node's module cache: once we override db.query/db.connect here,
 * every already-loaded module that holds a reference to the db module object will
 * use the new functions because they read off the same exported object.
 *
 * Usage:
 *   const testDb = require('../helpers/testDb');
 *   beforeAll(() => testDb.setup());
 *   afterAll(() => testDb.teardown());
 *   // use testDb.query() inside tests for direct DB inspection
 */

require('dotenv').config();
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');

const connectionString = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('No database URL found for tests');

let pool = null;
let schemaName = null;

async function setup() {
  pool = new Pool({
    connectionString,
    max: 5,
    ssl: { rejectUnauthorized: false },
  });

  schemaName = `ts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  // Create isolated schema and run migration inside it
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA "${schemaName}"`);
    await client.query(`SET search_path TO "${schemaName}"`);

    const migrationSql = fs.readFileSync(
      path.join(__dirname, '../../migrations/001_initial_schema.sql'),
      'utf8'
    );
    await client.query(migrationSql);
  } finally {
    client.release();
  }

  // Override the shared db module so all service code uses this schema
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
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      client.release();
    }
    await pool.end();
    pool = null;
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

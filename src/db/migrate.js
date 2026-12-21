'use strict';

/**
 * Simple migration runner.
 * - Reads every .sql file in /migrations in alphabetical order.
 * - Tracks applied migrations in a `schema_migrations` table.
 * - Skips already-applied files.
 * - Runs at startup (called from server.js).
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('./index');

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');

async function runMigrations() {
  // Ensure tracking table exists
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    console.log('No migration files found – skipping.');
    return;
  }

  for (const file of files) {
    const { rows } = await db.query(
      'SELECT 1 FROM schema_migrations WHERE filename = $1',
      [file]
    );
    if (rows.length > 0) {
      console.log(`  ✓ already applied: ${file}`);
      continue;
    }

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1)',
        [file]
      );
      await client.query('COMMIT');
      console.log(`  ✅ applied: ${file}`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`  ❌ failed: ${file}`, err.message);
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = runMigrations;

// Allow direct execution: node src/db/migrate.js
if (require.main === module) {
  runMigrations()
    .then(() => {
      console.log('Migrations complete.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration error:', err);
      process.exit(1);
    });
}

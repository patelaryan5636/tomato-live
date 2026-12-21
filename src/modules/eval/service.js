'use strict';

const bcrypt = require('bcrypt');
const db = require('../../db/index');
const { signEvalToken } = require('../auth/jwt');
const crypto = require('crypto');

const SALT_ROUNDS = 10; // lighter for eval seeding speed

/**
 * Seed n actors of a given role.
 * Returns array of { id, token, ...extras }.
 * Uses a transaction so the whole batch succeeds or rolls back.
 *
 * near: { lat, lng } — used as the saved location for customers
 *   and as a base for rider registration (riders get a jitter so
 *   they're spread near the point).
 */
async function seedActors({ riders, restaurants, customers, near, rider_capacity }) {
  // A single throwaway password for all eval users (never exposed)
  const evalPassword = 'eval-' + crypto.randomBytes(8).toString('hex');
  const passwordHash = await bcrypt.hash(evalPassword, SALT_ROUNDS);

  const riderRows = [];
  const restaurantRows = [];
  const customerRows = [];

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // ── Riders ───────────────────────────────────────────────────────────────
    for (let i = 0; i < riders; i++) {
      const email = `eval-rider-${Date.now()}-${i}-${crypto.randomBytes(4).toString('hex')}@eval.test`;
      const name = `Eval Rider ${i + 1}`;

      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, role, name, lat, lng)
         VALUES ($1, $2, 'rider', $3, $4, $5)
         RETURNING id`,
        [email, passwordHash, name, near.lat, near.lng]
      );
      const userId = rows[0].id;

      await client.query(
        `INSERT INTO riders (id, capacity, active_count) VALUES ($1, $2, 0)`,
        [userId, rider_capacity]
      );

      const token = signEvalToken({ id: userId, role: 'rider' });
      riderRows.push({ id: userId, token, capacity: rider_capacity });
    }

    // ── Restaurants ──────────────────────────────────────────────────────────
    for (let i = 0; i < restaurants; i++) {
      const email = `eval-restaurant-${Date.now()}-${i}-${crypto.randomBytes(4).toString('hex')}@eval.test`;
      const name = `Eval Restaurant ${i + 1}`;

      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, role, name, lat, lng)
         VALUES ($1, $2, 'restaurant', $3, $4, $5)
         RETURNING id`,
        [email, passwordHash, name, near.lat, near.lng]
      );
      const userId = rows[0].id;

      const token = signEvalToken({ id: userId, role: 'restaurant' });
      restaurantRows.push({ id: userId, token });
    }

    // ── Customers ─────────────────────────────────────────────────────────────
    for (let i = 0; i < customers; i++) {
      const email = `eval-customer-${Date.now()}-${i}-${crypto.randomBytes(4).toString('hex')}@eval.test`;
      const name = `Eval Customer ${i + 1}`;

      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, role, name, lat, lng)
         VALUES ($1, $2, 'customer', $3, $4, $5)
         RETURNING id`,
        [email, passwordHash, name, near.lat, near.lng]
      );
      const userId = rows[0].id;

      const token = signEvalToken({ id: userId, role: 'customer' });
      customerRows.push({ id: userId, token });
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return { riders: riderRows, restaurants: restaurantRows, customers: customerRows };
}

module.exports = { seedActors };

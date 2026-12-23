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

  const actors = {
    riders: [],
    restaurants: [],
    customers: [],
  };
  const actorByEmail = new Map();

  function prepareActors(role, count, label) {
    const records = [];
    for (let i = 0; i < count; i++) {
      const email = `eval-${role}-${Date.now()}-${i}-${crypto.randomBytes(4).toString('hex')}@eval.test`;
      const actor = {
        email,
        role,
        name: `Eval ${label} ${i + 1}`,
      };
      records.push(actor);
      actorByEmail.set(email, actor);
    }
    return records;
  }

  actors.riders = prepareActors('rider', riders, 'Rider');
  actors.restaurants = prepareActors('restaurant', restaurants, 'Restaurant');
  actors.customers = prepareActors('customer', customers, 'Customer');
  const actorRecords = [
    ...actors.riders,
    ...actors.restaurants,
    ...actors.customers,
  ];

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const { rows: insertedUsers } = await client.query(
      `INSERT INTO users (email, password_hash, role, name, lat, lng)
       SELECT actor.email, $4, actor.role, actor.name, $5, $6
       FROM unnest($1::text[], $2::text[], $3::text[])
         AS actor(email, role, name)
       RETURNING id, email, role`,
      [
        actorRecords.map((actor) => actor.email),
        actorRecords.map((actor) => actor.role),
        actorRecords.map((actor) => actor.name),
        passwordHash,
        near.lat,
        near.lng,
      ]
    );

    for (const user of insertedUsers) {
      const actor = actorByEmail.get(user.email);
      actor.id = user.id;
      actor.token = signEvalToken({ id: user.id, role: user.role });
    }

    await client.query(
      `INSERT INTO riders (id, capacity, active_count)
       SELECT rider_id, $2, 0
       FROM unnest($1::uuid[]) AS rider(rider_id)`,
      [actors.riders.map((rider) => rider.id), rider_capacity]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return {
    riders: actors.riders.map(({ id, token }) => ({ id, token, capacity: rider_capacity })),
    restaurants: actors.restaurants.map(({ id, token }) => ({ id, token })),
    customers: actors.customers.map(({ id, token }) => ({ id, token })),
  };
}

module.exports = { seedActors };

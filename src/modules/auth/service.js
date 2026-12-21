'use strict';

const bcrypt = require('bcrypt');
const db = require('../../db/index');
const { signToken } = require('./jwt');
const { createError } = require('../../middleware/errorHandler');

const SALT_ROUNDS = 12;

/**
 * Register a new user (customer, restaurant, or rider).
 * Admin can never be created through this endpoint.
 */
async function register(data) {
  const { email, password, role, name, lat, lng, capacity } = data;

  // Block any attempt to register as admin
  if (role === 'admin') {
    throw createError(403, 'FORBIDDEN', 'Cannot register as admin');
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Insert user
    const userResult = await client.query(
      `INSERT INTO users (email, password_hash, role, name, lat, lng)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, email, role, name`,
      [email, passwordHash, role, name, lat ?? null, lng ?? null]
    );
    const user = userResult.rows[0];

    // If rider, also insert into riders table
    if (role === 'rider') {
      await client.query(
        `INSERT INTO riders (id, capacity, active_count) VALUES ($1, $2, 0)`,
        [user.id, capacity ?? 2]
      );
    }

    await client.query('COMMIT');

    const token = signToken({ id: user.id, role: user.role });
    return { token, user };
  } catch (err) {
    await client.query('ROLLBACK');
    // Unique violation on email
    if (err.code === '23505') {
      throw createError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Login with email + password, return JWT.
 */
async function login(email, password) {
  const { rows } = await db.query(
    'SELECT id, email, role, name, password_hash FROM users WHERE email = $1',
    [email]
  );

  if (rows.length === 0) {
    throw createError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
  }

  const user = rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw createError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
  }

  const token = signToken({ id: user.id, role: user.role });
  return {
    token,
    user: { id: user.id, email: user.email, role: user.role, name: user.name },
  };
}

/**
 * Seed the admin user from env variables.
 * Called once at startup. Idempotent — does nothing if admin already exists.
 */
async function seedAdmin(email, password) {
  const { rows } = await db.query(
    "SELECT id FROM users WHERE role = 'admin' LIMIT 1"
  );
  if (rows.length > 0) return; // already seeded

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  await db.query(
    `INSERT INTO users (email, password_hash, role, name)
     VALUES ($1, $2, 'admin', 'Admin')
     ON CONFLICT (email) DO NOTHING`,
    [email, passwordHash]
  );
  console.log('Admin user seeded:', email);
}

module.exports = { register, login, seedAdmin };

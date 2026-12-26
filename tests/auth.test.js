'use strict';

const request = require('supertest');
const testDb = require('./helpers/testDb');
const { getApp } = require('./helpers/testApp');

let app;

beforeAll(async () => {
  await testDb.setup();
  app = getApp();
}, 30000);

afterAll(async () => {
  await testDb.teardown();
}, 15000);

// ─── POST /api/auth/register ──────────────────────────────────────────────────

describe('POST /api/auth/register', () => {
  test('registers a customer and returns token + user', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'customer1@test.com', password: 'password123', role: 'customer', name: 'Alice' });

    expect(res.status).toBe(201);
    expect(res.body.token).toBeDefined();
    expect(res.body.user.email).toBe('customer1@test.com');
    expect(res.body.user.role).toBe('customer');
    expect(res.body.user.password_hash).toBeUndefined(); // never leak hash
  });

  test('registers a restaurant', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'rest1@test.com', password: 'password123', role: 'restaurant', name: 'Spice House' });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('restaurant');
  });

  test('registers a rider and creates riders row with capacity', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'rider1@test.com', password: 'password123', role: 'rider', name: 'Bob', capacity: 3 });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('rider');

    // Confirm riders table row was created
    const { rows } = await testDb.query('SELECT capacity FROM riders WHERE id = $1', [res.body.user.id]);
    expect(rows.length).toBe(1);
    expect(rows[0].capacity).toBe(3);
  });

  test('returns 409 on duplicate email', async () => {
    await request(app)
      .post('/api/auth/register')
      .send({ email: 'dup@test.com', password: 'password123', role: 'customer', name: 'Dup' });

    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'dup@test.com', password: 'password123', role: 'customer', name: 'Dup2' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  test('returns 400 on missing required fields', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'bad@test.com' }); // missing password, role, name

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(res.body.error.details)).toBe(true);
  });

  test('returns 400 on invalid email format', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'not-an-email', password: 'password123', role: 'customer', name: 'Bad' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test.each([
    ['lat-high', { lat: 90.1, lng: 0 }],
    ['lat-low', { lat: -90.1, lng: 0 }],
    ['lng-high', { lat: 0, lng: 180.1 }],
    ['lng-low', { lat: 0, lng: -180.1 }],
  ])('returns 400 for out-of-range registration coordinates (%s)', async (caseName, coordinates) => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        email: `coordinates-${caseName}@test.com`,
        password: 'password123',
        role: 'customer',
        name: 'Invalid coordinates',
        ...coordinates,
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('accepts registration coordinates on the geographic boundaries', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        email: 'coordinates-boundary@test.com',
        password: 'password123',
        role: 'customer',
        name: 'Boundary coordinates',
        lat: 90,
        lng: 180,
      });

    expect(res.status).toBe(201);
  });

  test('returns 400 on password shorter than 8 chars', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'short@test.com', password: 'short', role: 'customer', name: 'Short' });

    expect(res.status).toBe(400);
  });

  test('CANNOT register as admin', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'eviladmin@test.com', password: 'password123', role: 'admin', name: 'Hacker' });

    // Zod rejects 'admin' as a valid role (enum only allows customer/restaurant/rider)
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('register limiter returns 429 on request 301 within 15 minutes', async () => {
    const clientIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    let response;
    for (let attempt = 0; attempt < 301; attempt += 1) {
      response = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', clientIp)
        .send({});
    }

    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toMatch(/^\d+$/);
    expect(response.body.error.code).toBe('RATE_LIMITED');
    expect(response.body.error.details).toEqual([]);
  });
});

// ─── POST /api/auth/login ─────────────────────────────────────────────────────

describe('POST /api/auth/login', () => {
  const email = 'loginuser@test.com';
  const password = 'mypassword1';

  beforeAll(async () => {
    await request(app)
      .post('/api/auth/register')
      .send({ email, password, role: 'customer', name: 'Login User' });
  });

  describe('rate limit response contract', () => {
    test('31 failed logins trigger 429; successful logins do not count', async () => {
      const clientIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
      const successful = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', clientIp)
        .send({ email, password });
      expect(successful.status).toBe(200);

      let response;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        response = await request(app)
          .post('/api/auth/login')
          .set('X-Forwarded-For', clientIp)
          .send({ email, password: 'wrong-password' });
        expect(response.status).toBe(401);
      }
      response = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', clientIp)
        .send({ email, password: 'wrong-password' });

      expect(response.status).toBe(429);
      expect(response.headers['retry-after']).toMatch(/^\d+$/);
      expect(response.body).toEqual({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, please try again later',
          details: [],
        },
      });

      const unmeteredRequests = [
        request(app).post('/api/orders').send({}),
        request(app).post('/api/orders/not-a-uuid/status').send({ status: 'READY' }),
        request(app).post('/api/riders/not-a-uuid/location').send({ lat: 0, lng: 0 }),
        request(app).get('/api/riders/not-a-uuid/offers'),
        request(app).post('/api/riders/not-a-uuid/offers/not-an-id/accept'),
        request(app).post('/api/payments/webhook').send({}),
        request(app).get('/api/orders/not-a-uuid/track'),
      ];
      for (const unmeteredRequest of unmeteredRequests) {
        const unmeteredResponse = await unmeteredRequest.set('X-Forwarded-For', clientIp);
        expect(unmeteredResponse.status).not.toBe(429);
      }
  });
  });

  test('returns 200 with token on correct credentials', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email, password });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
    expect(res.body.user.email).toBe(email);
  });

  test('returns 401 on wrong password', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'wrongpassword' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  test('returns 401 on unknown email', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@test.com', password: 'password123' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  test('returns 400 on missing fields', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email });

    expect(res.status).toBe(400);
  });
});

// ─── JWT middleware (authenticate) ───────────────────────────────────────────

describe('JWT / authenticate middleware', () => {
  test('returns 401 when no token provided on a protected route', async () => {
    // /api/eval/actors requires the route to exist and go through the app stack.
    // We test the middleware directly by calling a protected route stub.
    // For now, verify that a missing token on a known route returns 401.
    // We'll add a protected test route inline here.
    const express = require('express');
    const { authenticate } = require('../src/middleware/authenticate');
    const { errorHandler } = require('../src/middleware/errorHandler');

    const testRouter = express();
    testRouter.use(express.json());
    testRouter.get('/protected', authenticate, (_req, res) => res.json({ ok: true }));
    testRouter.use(errorHandler);

    const res = await request(testRouter).get('/protected');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  test('returns 401 on malformed token', async () => {
    const express = require('express');
    const { authenticate } = require('../src/middleware/authenticate');
    const { errorHandler } = require('../src/middleware/errorHandler');

    const testRouter = express();
    testRouter.use(express.json());
    testRouter.get('/protected', authenticate, (_req, res) => res.json({ ok: true }));
    testRouter.use(errorHandler);

    const res = await request(testRouter)
      .get('/protected')
      .set('Authorization', 'Bearer not.a.valid.jwt');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  test('passes with a valid token and sets req.user', async () => {
    // Register and get a real token
    const regRes = await request(app)
      .post('/api/auth/register')
      .send({ email: 'jwttest@test.com', password: 'password123', role: 'customer', name: 'JWT Test' });

    const token = regRes.body.token;

    const express = require('express');
    const { authenticate } = require('../src/middleware/authenticate');
    const { errorHandler } = require('../src/middleware/errorHandler');

    const testRouter = express();
    testRouter.use(express.json());
    testRouter.get('/protected', authenticate, (req, res) => res.json({ user: req.user }));
    testRouter.use(errorHandler);

    const res = await request(testRouter)
      .get('/protected')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('customer');
  });
});

// ─── requireRole middleware ───────────────────────────────────────────────────

describe('requireRole middleware', () => {
  let customerToken, restaurantToken, riderToken;

  beforeAll(async () => {
    const c = await request(app).post('/api/auth/register')
      .send({ email: 'role_c@test.com', password: 'password123', role: 'customer', name: 'RoleC' });
    customerToken = c.body.token;

    const r = await request(app).post('/api/auth/register')
      .send({ email: 'role_r@test.com', password: 'password123', role: 'restaurant', name: 'RoleR' });
    restaurantToken = r.body.token;

    const ri = await request(app).post('/api/auth/register')
      .send({ email: 'role_ri@test.com', password: 'password123', role: 'rider', name: 'RoleRi' });
    riderToken = ri.body.token;
  });

  function makeRoleApp(allowedRole) {
    const express = require('express');
    const { authenticate } = require('../src/middleware/authenticate');
    const { requireRole } = require('../src/middleware/authenticate');
    const { errorHandler } = require('../src/middleware/errorHandler');

    const a = express();
    a.use(express.json());
    a.get('/test', authenticate, requireRole(allowedRole), (_req, res) => res.json({ ok: true }));
    a.use(errorHandler);
    return a;
  }

  test('allows the correct role through', async () => {
    const a = makeRoleApp('customer');
    const res = await request(a).get('/test').set('Authorization', `Bearer ${customerToken}`);
    expect(res.status).toBe(200);
  });

  test('blocks a different role with 403', async () => {
    const a = makeRoleApp('restaurant');
    const res = await request(a).get('/test').set('Authorization', `Bearer ${customerToken}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('rider blocked from restaurant-only route', async () => {
    const a = makeRoleApp('restaurant');
    const res = await request(a).get('/test').set('Authorization', `Bearer ${riderToken}`);
    expect(res.status).toBe(403);
  });

  test('restaurant allowed on restaurant route', async () => {
    const a = makeRoleApp('restaurant');
    const res = await request(a).get('/test').set('Authorization', `Bearer ${restaurantToken}`);
    expect(res.status).toBe(200);
  });
});

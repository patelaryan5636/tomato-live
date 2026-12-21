'use strict';

const request = require('supertest');
const testDb = require('./helpers/testDb');
const { getApp } = require('./helpers/testApp');
const jwt = require('jsonwebtoken');

let app;

beforeAll(async () => {
  await testDb.setup();
  app = getApp();
}, 30000);

afterAll(async () => {
  await testDb.teardown();
}, 15000);

// ─── POST /api/eval/actors ────────────────────────────────────────────────────

describe('POST /api/eval/actors', () => {
  const validBody = {
    riders: 2,
    restaurants: 1,
    customers: 2,
    near: { lat: 12.9716, lng: 77.5946 },
    rider_capacity: 2,
  };

  test('returns 200 with correct shape', async () => {
    const res = await request(app).post('/api/eval/actors').send(validBody);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.riders)).toBe(true);
    expect(Array.isArray(res.body.restaurants)).toBe(true);
    expect(Array.isArray(res.body.customers)).toBe(true);
  });

  test('riders have id, token, capacity', async () => {
    const res = await request(app).post('/api/eval/actors').send(validBody);

    expect(res.status).toBe(200);
    res.body.riders.forEach((r) => {
      expect(r.id).toBeDefined();
      expect(r.token).toBeDefined();
      expect(r.capacity).toBe(validBody.rider_capacity);
    });
  });

  test('restaurants have id and token', async () => {
    const res = await request(app).post('/api/eval/actors').send(validBody);

    res.body.restaurants.forEach((r) => {
      expect(r.id).toBeDefined();
      expect(r.token).toBeDefined();
    });
  });

  test('customers have id and token', async () => {
    const res = await request(app).post('/api/eval/actors').send(validBody);

    res.body.customers.forEach((c) => {
      expect(c.id).toBeDefined();
      expect(c.token).toBeDefined();
    });
  });

  test('returns exactly the requested number of each actor', async () => {
    const body = { riders: 3, restaurants: 2, customers: 4, near: { lat: 12.9, lng: 77.5 }, rider_capacity: 2 };
    const res = await request(app).post('/api/eval/actors').send(body);

    expect(res.body.riders.length).toBe(3);
    expect(res.body.restaurants.length).toBe(2);
    expect(res.body.customers.length).toBe(4);
  });

  test('eval tokens last at least 25 days (30-day expiry)', () => {
    // We test this by decoding the token (without verifying the signature
    // — we just want to inspect the exp claim).
    return request(app).post('/api/eval/actors').send(validBody).then((res) => {
      const token = res.body.riders[0].token;
      const decoded = jwt.decode(token);
      const secondsUntilExpiry = decoded.exp - Math.floor(Date.now() / 1000);
      const daysUntilExpiry = secondsUntilExpiry / 86400;
      expect(daysUntilExpiry).toBeGreaterThan(25);
    });
  });

  test('rider rows inserted in riders table with correct capacity', async () => {
    const res = await request(app).post('/api/eval/actors').send(validBody);

    for (const rider of res.body.riders) {
      const { rows } = await testDb.query(
        'SELECT capacity, active_count FROM riders WHERE id = $1',
        [rider.id]
      );
      expect(rows.length).toBe(1);
      expect(rows[0].capacity).toBe(validBody.rider_capacity);
      expect(rows[0].active_count).toBe(0);
    }
  });

  test('eval tokens decode to the correct role', () => {
    return request(app).post('/api/eval/actors').send(validBody).then((res) => {
      const riderToken = jwt.decode(res.body.riders[0].token);
      const restaurantToken = jwt.decode(res.body.restaurants[0].token);
      const customerToken = jwt.decode(res.body.customers[0].token);

      expect(riderToken.role).toBe('rider');
      expect(restaurantToken.role).toBe('restaurant');
      expect(customerToken.role).toBe('customer');
    });
  });

  test('returns 400 on missing near field', async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('returns 400 on riders = 0', async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ ...validBody, riders: 0 });

    expect(res.status).toBe(400);
  });

  test('no auth required — no Authorization header needed', async () => {
    // This is the spec requirement: eval endpoint has NO auth
    const res = await request(app)
      .post('/api/eval/actors')
      .send(validBody);
    // No .set('Authorization', ...) — should still return 200
    expect(res.status).toBe(200);
  });
});

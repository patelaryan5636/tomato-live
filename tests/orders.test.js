'use strict';

const request = require('supertest');
const testDb  = require('./helpers/testDb');
const { getApp } = require('./helpers/testApp');

let app;

// ── Shared test actors ────────────────────────────────────────────────────────
let customerToken, customer2Token, restaurantToken, restaurant2Token, riderToken, rider2Token;
let customerId, restaurantId, restaurant2Id, riderId;

// A restaurant with a saved location (used as pickup point)
const RESTAURANT_LAT = 12.9716;
const RESTAURANT_LNG = 77.5946;
const DROP_LAT = 12.9800;
const DROP_LNG = 77.6000;

const ITEM = { name: 'Burger', price: 150, quantity: 2 }; // total = 300

beforeAll(async () => {
  await testDb.setup();
  app = getApp();

  // Register customer
  let r = await request(app).post('/api/auth/register').send({
    email: 'orders_cust@t.com', password: 'password1', role: 'customer',
    name: 'Customer', lat: DROP_LAT, lng: DROP_LNG,
  });
  customerToken = r.body.token; customerId = r.body.user.id;

  // Register second customer
  r = await request(app).post('/api/auth/register').send({
    email: 'orders_cust2@t.com', password: 'password1', role: 'customer',
    name: 'Customer2', lat: DROP_LAT, lng: DROP_LNG,
  });
  customer2Token = r.body.token;

  // Register restaurant (with location → becomes pickup point)
  r = await request(app).post('/api/auth/register').send({
    email: 'orders_rest@t.com', password: 'password1', role: 'restaurant',
    name: 'RestaurantA', lat: RESTAURANT_LAT, lng: RESTAURANT_LNG,
  });
  restaurantToken = r.body.token; restaurantId = r.body.user.id;

  // Register second restaurant (owns nothing in tests)
  r = await request(app).post('/api/auth/register').send({
    email: 'orders_rest2@t.com', password: 'password1', role: 'restaurant',
    name: 'RestaurantB', lat: RESTAURANT_LAT, lng: RESTAURANT_LNG,
  });
  restaurant2Token = r.body.token; restaurant2Id = r.body.user.id;

  // Register rider
  r = await request(app).post('/api/auth/register').send({
    email: 'orders_rider@t.com', password: 'password1', role: 'rider',
    name: 'Rider', capacity: 2,
  });
  riderToken = r.body.token; riderId = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'orders_rider2@t.com', password: 'password1', role: 'rider',
    name: 'Rider2', capacity: 2,
  });
  rider2Token = r.body.token;
}, 30000);

afterAll(async () => { await testDb.teardown(); }, 15000);

test('/docs serves Swagger UI and OpenAPI includes required contract endpoints', async () => {
  const docs = await request(app).get('/docs/');
  expect(docs.status).toBe(200);

  const YAML = require('yamljs');
  const path = require('path');
  const spec = YAML.load(path.join(__dirname, '../docs/openapi.yaml'));
  for (const requiredPath of [
    '/orders',
    '/orders/{id}',
    '/orders/{id}/status',
    '/orders/{id}/track',
    '/riders/{id}/location',
    '/riders/{id}/offers',
    '/riders/{id}/offers/{offerId}/accept',
    '/riders/{id}/offers/{offerId}/decline',
    '/admin/dispatch-debug',
  ]) {
    expect(spec.paths).toHaveProperty(requiredPath);
  }
});

// ── Helpers ───────────────────────────────────────────────────────────────────

async function placeOrder(token, key, overrides = {}) {
  return request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send({
      restaurant_id: restaurantId,
      items: [ITEM],
      drop: { lat: DROP_LAT, lng: DROP_LNG },
      ...overrides,
    });
}

async function setStatus(token, orderId, status) {
  return request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status });
}

/** Force payment_status = 'PAID' directly in the test DB */
async function markPaid(orderId) {
  await testDb.query(
    `UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [orderId]
  );
}

/** Force order into a given status directly (bypass state machine, for setup) */
async function forceStatus(orderId, status) {
  await testDb.query(
    `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2`,
    [status, orderId]
  );
}

/** Assign a rider directly (for READY→PICKED_UP tests) */
async function assignRider(orderId, rId) {
  // Reset active_count first so we never violate the capacity CHECK constraint
  // across repeated test calls that share the same rider.
  await testDb.query(
    `UPDATE riders SET active_count = 0 WHERE id = $1`, [rId]
  );
  await testDb.query(
    `UPDATE orders SET rider_id = $1, updated_at = now() WHERE id = $2`,
    [rId, orderId]
  );
  await testDb.query(
    `UPDATE riders SET active_count = 1 WHERE id = $1`, [rId]
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. POST /api/orders — create and idempotency
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/orders', () => {
  test('creates an order and returns 201 with correct shape', async () => {
    const res = await placeOrder(customerToken, 'key-create-1');
    expect(res.status).toBe(201);
    expect(res.body.id).toBeDefined();
    expect(res.body.status).toBe('PLACED');
    expect(res.body.total).toBe(300);       // 150 * 2
    expect(res.body.payment_status).toBe('PENDING');
    expect(res.body.restaurant_id).toBe(restaurantId);
    expect(res.body.customer_id).toBe(customerId);
    expect(res.body.rider_id).toBeNull();
    expect(res.body.drop_lat).toBe(DROP_LAT);
    expect(res.body.drop_lng).toBe(DROP_LNG);
    expect(res.body.pickup_lat).toBe(RESTAURANT_LAT);  // from restaurant's saved location
    expect(res.body.pickup_lng).toBe(RESTAURANT_LNG);
  });

  test('accepts restaurantId (camelCase alias)', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-camel-1')
      .send({ restaurantId, items: [ITEM], drop: { lat: DROP_LAT, lng: DROP_LNG } });
    expect(res.status).toBe(201);
  });

  test('accepts qty/unit_price aliases, latitude/longitude drop, and ignores extras', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-aliases-1')
      .send({
        restaurantId,
        items: [{ name: 'Burger', unit_price: 125, qty: 2, bonus: 'ignored' }],
        drop: { latitude: DROP_LAT, longitude: DROP_LNG, accuracy: 10 },
        unknown: 'ignored',
      });
    expect(res.status).toBe(201);
    expect(res.body.total).toBe(250);
    expect(res.body.drop_lat).toBe(DROP_LAT);
    expect(res.body.drop_lng).toBe(DROP_LNG);
  });

  test('accepts top-level drop_lat/drop_lng aliases', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-drop-alias-1')
      .send({
        restaurant_id: restaurantId,
        items: [{ price: 100, quantity: 3 }],
        drop_lat: DROP_LAT,
        drop_lng: DROP_LNG,
      });
    expect(res.status).toBe(201);
    expect(res.body.total).toBe(300);
  });

  test('malformed JSON returns 400 standard error envelope', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-malformed')
      .set('Content-Type', 'application/json')
      .send('{"restaurant_id":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: {
        code: 'MALFORMED_JSON',
        message: 'Malformed JSON request body',
        details: [],
      },
    });
  });

  test('falls back to customer saved location when drop is omitted', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-savedloc-1')
      .send({ restaurant_id: restaurantId, items: [ITEM] });
    expect(res.status).toBe(201);
    expect(res.body.drop_lat).toBe(DROP_LAT);
  });

  test('400 when Idempotency-Key header is missing', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ restaurant_id: restaurantId, items: [ITEM], drop: { lat: DROP_LAT, lng: DROP_LNG } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  test('403 when a restaurant tries to create an order', async () => {
    const res = await placeOrder(restaurantToken, 'key-rest-create');
    expect(res.status).toBe(403);
  });

  test('400 on empty items array', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-emptyitems')
      .send({ restaurant_id: restaurantId, items: [], drop: { lat: DROP_LAT, lng: DROP_LNG } });
    expect(res.status).toBe(400);
  });

  test('404 when restaurant_id does not exist', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-badrest')
      .send({ restaurant_id: '00000000-0000-0000-0000-000000000000', items: [ITEM], drop: { lat: DROP_LAT, lng: DROP_LNG } });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('RESTAURANT_NOT_FOUND');
  });

  test('401 without token', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Idempotency-Key', 'key-noauth')
      .send({ restaurant_id: restaurantId, items: [ITEM], drop: { lat: DROP_LAT, lng: DROP_LNG } });
    expect(res.status).toBe(401);
  });
});

// ── Idempotency ───────────────────────────────────────────────────────────────

describe('POST /api/orders idempotency', () => {
  const KEY = 'idem-key-1';
  let firstOrderId;

  test('first call returns 201', async () => {
    const res = await placeOrder(customerToken, KEY);
    expect(res.status).toBe(201);
    firstOrderId = res.body.id;
  });

  test('second call with same key+body returns 200 with same order', async () => {
    const res = await placeOrder(customerToken, KEY);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(firstOrderId);
  });

  test('same key but different body returns 422', async () => {
    const res = await placeOrder(customerToken, KEY, {
      items: [{ name: 'Pizza', price: 200, quantity: 1 }],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  test('same key for a different customer is a NEW order (keys are per-customer)', async () => {
    const res = await placeOrder(customer2Token, KEY); // same key, different customer
    expect(res.status).toBe(201);
    expect(res.body.id).not.toBe(firstOrderId);
  });
});

// ── Parallel idempotency race ─────────────────────────────────────────────────

describe('POST /api/orders parallel race — 20 concurrent requests, 1 key', () => {
  test('produces exactly one order row in the database', async () => {
    const KEY = `race-key-${Date.now()}`;
    const body = {
      restaurant_id: restaurantId,
      items: [ITEM],
      drop: { lat: DROP_LAT, lng: DROP_LNG },
    };

    // Fire 20 concurrent requests with the same key
    const promises = Array.from({ length: 20 }, () =>
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', KEY)
        .send(body)
    );
    const results = await Promise.all(promises);

    // Exactly one 201, rest are 200
    const created = results.filter((r) => r.status === 201);
    const cached  = results.filter((r) => r.status === 200);
    expect(created.length).toBe(1);
    expect(cached.length).toBe(19);

    // All responses have the same order id
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);

    // DB has exactly one row for this order
    const { rows } = await testDb.query(
      `SELECT COUNT(*) FROM orders WHERE id = $1`,
      [created[0].body.id]
    );
    expect(parseInt(rows[0].count)).toBe(1);
  }, 30000);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. GET /api/orders/:id
// ═══════════════════════════════════════════════════════════════════════════════

describe('GET /api/orders/:id', () => {
  let orderId;
  beforeAll(async () => {
    const res = await placeOrder(customerToken, `key-get-${Date.now()}`);
    orderId = res.body.id;
  });

  test('customer can get own order', async () => {
    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(orderId);
  });

  test('owning restaurant can get the order', async () => {
    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${restaurantToken}`);
    expect(res.status).toBe(200);
  });

  test('another restaurant cannot get the order', async () => {
    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${restaurant2Token}`);
    expect(res.status).toBe(403);
  });

  test('unassigned rider cannot get the order', async () => {
    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${riderToken}`);
    expect(res.status).toBe(403);
  });

  test('returns 404 for unknown id', async () => {
    const res = await request(app)
      .get('/api/orders/00000000-0000-0000-0000-000000000000')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(res.status).toBe(404);
  });

  test('returns 400 for malformed UUIDs in order route parameters', async () => {
    const headers = { Authorization: `Bearer ${customerToken}` };
    const getRes = await request(app)
      .get('/api/orders/not-a-uuid')
      .set(headers);
    const statusRes = await request(app)
      .post('/api/orders/not-a-uuid/status')
      .set(headers)
      .send({ status: 'CANCELLED' });

    expect(getRes.status).toBe(400);
    expect(getRes.body.error.code).toBe('VALIDATION_ERROR');
    expect(statusRes.status).toBe(400);
    expect(statusRes.body.error.code).toBe('VALIDATION_ERROR');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. POST /api/orders/:id/status — state machine
// ═══════════════════════════════════════════════════════════════════════════════

// Helper to create a fresh PLACED order for each test
async function freshOrder() {
  const key = `sm-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const res = await placeOrder(customerToken, key);
  return res.body.id;
}

describe('State machine — legal transitions', () => {
  test('accepts lowercase status values', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'accepted');
    const res = await setStatus(restaurantToken, id, 'ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('READY');
  });

  test('PLACED → CANCELLED by customer', async () => {
    const id = await freshOrder();
    const res = await setStatus(customerToken, id, 'CANCELLED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
  });

  test('customer cannot cancel another customer’s PLACED order', async () => {
    const id = await freshOrder();
    const res = await setStatus(customer2Token, id, 'CANCELLED');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');

    const unchanged = await request(app)
      .get(`/api/orders/${id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(unchanged.body.status).toBe('PLACED');
  });

  test('PLACED → CANCELLED by owning restaurant', async () => {
    const id = await freshOrder();
    const res = await setStatus(restaurantToken, id, 'CANCELLED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
  });

  test('PLACED → ACCEPTED by restaurant after payment', async () => {
    const id = await freshOrder();
    await markPaid(id);
    const res = await setStatus(restaurantToken, id, 'ACCEPTED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACCEPTED');
  });

  test('ACCEPTED → READY by owning restaurant', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    const res = await setStatus(restaurantToken, id, 'READY');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('READY');
  });

  test('ACCEPTED → CANCELLED by customer', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    const res = await setStatus(customerToken, id, 'CANCELLED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
  });

  test('customer cannot cancel another customer’s ACCEPTED order', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    const res = await setStatus(customer2Token, id, 'CANCELLED');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');

    const unchanged = await request(app)
      .get(`/api/orders/${id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(unchanged.body.status).toBe('ACCEPTED');
  });

  test('ACCEPTED → CANCELLED by restaurant', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    const res = await setStatus(restaurantToken, id, 'CANCELLED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
  });

  test('READY → PICKED_UP by assigned rider', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    await assignRider(id, riderId);
    const res = await setStatus(riderToken, id, 'PICKED_UP');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('PICKED_UP');
  });

  test('PICKED_UP → DELIVERED by assigned rider', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    await assignRider(id, riderId);
    await setStatus(riderToken, id, 'PICKED_UP');
    const res = await setStatus(riderToken, id, 'DELIVERED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('DELIVERED');
  });

  test('PICKED_UP → DELIVERED by a different rider → 403', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    await assignRider(id, riderId);
    await setStatus(riderToken, id, 'PICKED_UP');
    const res = await setStatus(rider2Token, id, 'DELIVERED');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');

    const unchanged = await request(app)
      .get(`/api/orders/${id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(unchanged.body.status).toBe('PICKED_UP');
  });

  test('READY → CANCELLED by admin', async () => {
    // Register admin for this test
    const adminRes = await testDb.query(
      `SELECT id FROM users WHERE role = 'admin' LIMIT 1`
    );
    // Seed admin directly since seedAdmin() is not called in test app
    let adminToken;
    if (adminRes.rows.length === 0) {
      const bcrypt = require('bcrypt');
      const hash = await bcrypt.hash('adminpass', 10);
      const ins = await testDb.query(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ('admin_sm@t.com', $1, 'admin', 'Admin') RETURNING id`, [hash]
      );
      const { signToken } = require('../src/modules/auth/jwt');
      adminToken = signToken({ id: ins.rows[0].id, role: 'admin' });
    } else {
      const { signToken } = require('../src/modules/auth/jwt');
      adminToken = signToken({ id: adminRes.rows[0].id, role: 'admin' });
    }

    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    const res = await setStatus(adminToken, id, 'CANCELLED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
  });
});

describe('State machine — illegal transitions (all must return 409 or 403)', () => {
  test('PLACED → ACCEPTED without payment → 409 PAYMENT_REQUIRED', async () => {
    const id = await freshOrder();
    const res = await setStatus(restaurantToken, id, 'ACCEPTED');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  test('PLACED → READY → 409 (skipping ACCEPTED)', async () => {
    const id = await freshOrder();
    const res = await setStatus(restaurantToken, id, 'READY');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_TRANSITION');
  });

  test('PLACED → DELIVERED → 409', async () => {
    const id = await freshOrder();
    const res = await setStatus(restaurantToken, id, 'DELIVERED');
    expect(res.status).toBe(409);
  });

  test('PLACED → PICKED_UP → 409', async () => {
    const id = await freshOrder();
    const res = await setStatus(riderToken, id, 'PICKED_UP');
    expect(res.status).toBe(409);
  });

  test('PLACED → ACCEPTED by customer → 409 (customers cannot accept)', async () => {
    const id = await freshOrder();
    await markPaid(id);
    const res = await setStatus(customerToken, id, 'ACCEPTED');
    expect(res.status).toBe(409); // customer role not permitted for this transition
  });

  test('PLACED → ACCEPTED by wrong restaurant → 403', async () => {
    const id = await freshOrder();
    await markPaid(id);
    const res = await setStatus(restaurant2Token, id, 'ACCEPTED');
    expect(res.status).toBe(403);
  });

  test('READY → PICKED_UP by customer → 409 (customers cannot pick up)', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    const res = await setStatus(customerToken, id, 'PICKED_UP');
    expect(res.status).toBe(409); // customer role not permitted
  });

  test('READY → PICKED_UP by unassigned rider → 403', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    // No rider assigned — riderToken is unassigned
    const res = await setStatus(riderToken, id, 'PICKED_UP');
    expect(res.status).toBe(403);
  });

  test('READY → CANCELLED by customer → 409', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    const res = await setStatus(customerToken, id, 'CANCELLED');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_TRANSITION');
  });

  test('READY → CANCELLED by restaurant → 409', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    const res = await setStatus(restaurantToken, id, 'CANCELLED');
    expect(res.status).toBe(409);
  });

  test('PICKED_UP → CANCELLED → 409 (never allowed from PICKED_UP)', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    await assignRider(id, riderId);
    await setStatus(riderToken, id, 'PICKED_UP');
    const res = await setStatus(customerToken, id, 'CANCELLED');
    expect(res.status).toBe(409);
  });

  test('DELIVERED → CANCELLED → 409 (terminal state)', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    await assignRider(id, riderId);
    await setStatus(riderToken, id, 'PICKED_UP');
    await setStatus(riderToken, id, 'DELIVERED');
    const res = await setStatus(customerToken, id, 'CANCELLED');
    expect(res.status).toBe(409);
  });

  test('CANCELLED → ACCEPTED → 409 (terminal state)', async () => {
    const id = await freshOrder();
    await setStatus(customerToken, id, 'CANCELLED');
    await markPaid(id);
    const res = await setStatus(restaurantToken, id, 'ACCEPTED');
    expect(res.status).toBe(409);
  });

  test('400 on invalid status value', async () => {
    const id = await freshOrder();
    const res = await request(app)
      .post(`/api/orders/${id}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'FLYING' });
    expect(res.status).toBe(400);
  });

  test('404 on unknown order id', async () => {
    const res = await setStatus(customerToken, '00000000-0000-0000-0000-000000000000', 'CANCELLED');
    expect(res.status).toBe(404);
  });
});

// ── Delivery releases rider capacity ─────────────────────────────────────────

describe('DELIVERED/CANCELLED releases rider active_count', () => {
  test('DELIVERED decrements active_count back to 0', async () => {
    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    await assignRider(id, riderId);
    // active_count is now 1 (set by assignRider helper)
    await setStatus(riderToken, id, 'PICKED_UP');
    await setStatus(riderToken, id, 'DELIVERED');
    const repeatedDelivery = await setStatus(riderToken, id, 'DELIVERED');
    expect(repeatedDelivery.status).toBe(409);

    const { rows } = await testDb.query(
      'SELECT active_count FROM riders WHERE id = $1', [riderId]
    );
    expect(rows[0].active_count).toBe(0);
  });

  test('CANCELLED releases rider capacity', async () => {
    // Reset rider count
    await testDb.query('UPDATE riders SET active_count = 0 WHERE id = $1', [riderId]);

    const id = await freshOrder();
    await markPaid(id);
    await setStatus(restaurantToken, id, 'ACCEPTED');
    await setStatus(restaurantToken, id, 'READY');
    await assignRider(id, riderId);

    // admin cancels
    const bcrypt = require('bcrypt');
    const { signToken } = require('../src/modules/auth/jwt');
    const adminRow = await testDb.query(`SELECT id FROM users WHERE role='admin' LIMIT 1`);
    let adminToken;
    if (adminRow.rows.length > 0) {
      adminToken = signToken({ id: adminRow.rows[0].id, role: 'admin' });
    } else {
      const hash = await bcrypt.hash('adminpass', 10);
      const ins = await testDb.query(
        `INSERT INTO users (email,password_hash,role,name) VALUES ('admin2_sm@t.com',$1,'admin','Admin2') RETURNING id`, [hash]
      );
      adminToken = signToken({ id: ins.rows[0].id, role: 'admin' });
    }

    await setStatus(adminToken, id, 'CANCELLED');

    const { rows } = await testDb.query(
      'SELECT active_count FROM riders WHERE id = $1', [riderId]
    );
    expect(rows[0].active_count).toBe(0);
  });
});

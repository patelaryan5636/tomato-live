'use strict';

const request    = require('supertest');
const testDb     = require('./helpers/testDb');
const testRedis  = require('./helpers/testRedis');
const { getApp } = require('./helpers/testApp');

let app;
let redis; // test-only client for direct assertions

// ── Test actors ───────────────────────────────────────────────────────────────
let rider1Token, rider1Id;
let rider2Token, rider2Id;
let customerToken, customerId;
let restaurantToken, restaurantId;

const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

beforeAll(async () => {
  await testDb.setup();
  redis = await testRedis.connect();
  app = getApp();

  let r = await request(app).post('/api/auth/register').send({
    email: 'rider_loc1@t.com', password: 'password1',
    role: 'rider', name: 'Rider1', capacity: 2,
  });
  rider1Token = r.body.token; rider1Id = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'rider_loc2@t.com', password: 'password1',
    role: 'rider', name: 'Rider2', capacity: 2,
  });
  rider2Token = r.body.token; rider2Id = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'rider_cust@t.com', password: 'password1',
    role: 'customer', name: 'Customer',
    lat: BASE_LAT, lng: BASE_LNG,
  });
  customerToken = r.body.token; customerId = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'rider_rest@t.com', password: 'password1',
    role: 'restaurant', name: 'Restaurant',
    lat: BASE_LAT, lng: BASE_LNG,
  });
  restaurantToken = r.body.token; restaurantId = r.body.user.id;
}, 30000);

afterAll(async () => {
  // Clean up Redis keys we created
  await redis.del('riders:geo');
  await redis.del('riders:lastseen');
  const cachedRiders = await redis.smembers('riders:offers:index');
  if (cachedRiders.length) {
    await redis.del(
      'riders:offers:index',
      ...cachedRiders.map((riderId) => `riders:offers:${riderId}`)
    );
  }
  await testRedis.disconnect();
  await testDb.teardown();
}, 15000);

async function clearLocationKeys() {
  await redis.del('riders:geo');
  await redis.del('riders:lastseen');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. POST /api/riders/:id/location
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/riders/:id/location', () => {
  beforeEach(clearLocationKeys);

  test('returns 204 on valid location', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    expect(res.status).toBe(204);
  });

  test('writes to Redis GEO (geopos confirms the entry)', async () => {
    await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    const pos = await redis.geopos('riders:geo', rider1Id);
    expect(pos[0]).not.toBeNull();
    const [storedLng, storedLat] = pos[0];
    expect(parseFloat(storedLat)).toBeCloseTo(BASE_LAT, 2);
    expect(parseFloat(storedLng)).toBeCloseTo(BASE_LNG, 2);
  });

  test('writes to Redis last-seen (zscore ≥ timestamp before request)', async () => {
    const before = Math.floor(Date.now() / 1000);

    await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    const score = await redis.zscore('riders:lastseen', rider1Id);
    expect(score).not.toBeNull();
    expect(parseInt(score, 10)).toBeGreaterThanOrEqual(before);
  });

  test('does NOT write to Postgres (active_count unchanged)', async () => {
    const { rows: before } = await testDb.query(
      'SELECT active_count FROM riders WHERE id = $1', [rider1Id]
    );

    await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    const { rows: after } = await testDb.query(
      'SELECT active_count FROM riders WHERE id = $1', [rider1Id]
    );
    expect(after[0].active_count).toBe(before[0].active_count);
  });

  test('400 on missing lat', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lng: BASE_LNG });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('400 on lat out of range (>90)', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 999, lng: BASE_LNG });

    expect(res.status).toBe(400);
  });

  test('400 on lng out of range (<-180)', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: -200 });

    expect(res.status).toBe(400);
  });

  test('403 when rider posts to another rider id (ownership check)', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider2Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('403 when a customer tries to post a location', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    expect(res.status).toBe(403);
  });

  test('401 without token', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    expect(res.status).toBe(401);
  });

  test('400 on malformed rider UUID route parameter', async () => {
    const res = await request(app)
      .post('/api/riders/not-a-uuid/location')
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('extra fields in body are ignored (lenient per spec §7)', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: BASE_LAT, lng: BASE_LNG, speed: 30, bearing: 90 });

    expect(res.status).toBe(204);
  });

  test('accepts latitude/longitude aliases', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ latitude: BASE_LAT, longitude: BASE_LNG, speed: 20 });
    expect(res.status).toBe(204);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. Offline rider excluded from findNearbyRiders
// ═══════════════════════════════════════════════════════════════════════════════

describe('Offline rider excluded from nearest-rider query', () => {
  // Import the module functions directly — they use the shared redis client
  // which is connected to the same Upstash instance
  const loc = require('../src/modules/riders/location');

  beforeEach(clearLocationKeys);

  test('a recently pinged rider is included in nearby results', async () => {
    await loc.setLocation(rider1Id, BASE_LAT, BASE_LNG);

    const nearby = await loc.findNearbyRiders(BASE_LAT, BASE_LNG, 10);
    const ids = nearby.map((r) => r.id);
    expect(ids).toContain(rider1Id);
  });

  test('a rider whose last-seen is > 60 s ago is excluded', async () => {
    const staleTs = Math.floor(Date.now() / 1000) - 90; // 90 s ago
    await redis.geoadd('riders:geo', BASE_LNG, BASE_LAT, rider2Id);
    await redis.zadd('riders:lastseen', staleTs, rider2Id);

    const nearby = await loc.findNearbyRiders(BASE_LAT, BASE_LNG, 10);
    const ids = nearby.map((r) => r.id);
    expect(ids).not.toContain(rider2Id);
  });

  test('only the online rider appears when both are in range but one is stale', async () => {
    // rider1 = fresh
    await loc.setLocation(rider1Id, BASE_LAT, BASE_LNG);
    // rider2 = stale (planted directly with old timestamp, slightly offset)
    const staleTs = Math.floor(Date.now() / 1000) - 90;
    await redis.geoadd('riders:geo', BASE_LNG + 0.001, BASE_LAT + 0.001, rider2Id);
    await redis.zadd('riders:lastseen', staleTs, rider2Id);

    const nearby = await loc.findNearbyRiders(BASE_LAT, BASE_LNG, 10);
    const ids = nearby.map((r) => r.id);
    expect(ids).toContain(rider1Id);
    expect(ids).not.toContain(rider2Id);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. Offline sweeper
// ═══════════════════════════════════════════════════════════════════════════════

describe('sweepOfflineRiders()', () => {
  const { sweepOfflineRiders } = require('../src/modules/riders/location');

  beforeEach(clearLocationKeys);

  test('removes riders last seen > 60 s ago from both GEO and lastseen', async () => {
    const staleTs = Math.floor(Date.now() / 1000) - 90;
    await redis.geoadd('riders:geo', BASE_LNG, BASE_LAT, rider1Id);
    await redis.zadd('riders:lastseen', staleTs, rider1Id);

    const removed = await sweepOfflineRiders();
    expect(removed).toBeGreaterThanOrEqual(1);

    const geoPos = await redis.geopos('riders:geo', rider1Id);
    expect(geoPos[0]).toBeNull();

    const lastSeen = await redis.zscore('riders:lastseen', rider1Id);
    expect(lastSeen).toBeNull();
  });

  test('keeps riders last seen within 60 s', async () => {
    const freshTs = Math.floor(Date.now() / 1000) - 10;
    await redis.geoadd('riders:geo', BASE_LNG, BASE_LAT, rider2Id);
    await redis.zadd('riders:lastseen', freshTs, rider2Id);

    await sweepOfflineRiders();

    const lastSeen = await redis.zscore('riders:lastseen', rider2Id);
    expect(lastSeen).not.toBeNull();
  });

  test('returns 0 when nothing is stale', async () => {
    const freshTs = Math.floor(Date.now() / 1000) - 5;
    await redis.geoadd('riders:geo', BASE_LNG, BASE_LAT, rider1Id);
    await redis.zadd('riders:lastseen', freshTs, rider1Id);

    const removed = await sweepOfflineRiders();
    expect(removed).toBe(0);
  });

  test('sweepOfflineRiders does NOT call db.query (no Postgres)', async () => {
    const staleTs = Math.floor(Date.now() / 1000) - 90;
    await redis.geoadd('riders:geo', BASE_LNG, BASE_LAT, rider1Id);
    await redis.zadd('riders:lastseen', staleTs, rider1Id);

    const db = require('../src/db/index');
    const originalQuery = db.query;
    let pgCallCount = 0;
    db.query = async (...args) => { pgCallCount++; return originalQuery(...args); };

    await sweepOfflineRiders();

    db.query = originalQuery;
    expect(pgCallCount).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. GET /api/riders/:id/offers
// ═══════════════════════════════════════════════════════════════════════════════

describe('GET /api/riders/:id/offers', () => {
  beforeEach(async () => {
    await redis.del(`riders:offers:${rider1Id}`);
    await redis.srem('riders:offers:index', rider1Id);
  });

  test('returns {"offers":[]} when rider has no pending offers', async () => {
    const res = await request(app)
      .get(`/api/riders/${rider1Id}/offers`)
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.offers)).toBe(true);
    expect(res.body.offers.length).toBe(0);
  });

  test('returns offer with correct shape {offer_id, order_id}', async () => {
    const orderId  = await createTestOrder();
    const offerId  = await insertPendingOffer(orderId, rider1Id, 30);

    const res = await request(app)
      .get(`/api/riders/${rider1Id}/offers`)
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(200);
    const found = res.body.offers.find((o) => o.offer_id === offerId);
    expect(found).toBeDefined();
    expect(found.offer_id).toBe(offerId);
    expect(found.order_id).toBe(orderId);
    expect(Object.keys(found).sort()).toEqual(['offer_id', 'order_id']);
  });

  test('normal offer poll is served from Redis without a Postgres query', async () => {
    const orderId = await createTestOrder();
    await insertPendingOffer(orderId, rider1Id, 30);
    const db = require('../src/db/index');
    const querySpy = jest.spyOn(db, 'query');
    try {
      const res = await request(app)
        .get(`/api/riders/${rider1Id}/offers`)
        .set('Authorization', `Bearer ${rider1Token}`);
      expect(res.status).toBe(200);
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      querySpy.mockRestore();
    }
  });

  test('expired offers are excluded', async () => {
    const orderId    = await createTestOrder();
    const expiredId  = await insertPendingOffer(orderId, rider1Id, -60); // expired 60 s ago

    const res = await request(app)
      .get(`/api/riders/${rider1Id}/offers`)
      .set('Authorization', `Bearer ${rider1Token}`);

    const found = res.body.offers.find((o) => o.offer_id === expiredId);
    expect(found).toBeUndefined();
  });

  test('403 when another rider requests offers', async () => {
    const res = await request(app)
      .get(`/api/riders/${rider1Id}/offers`)
      .set('Authorization', `Bearer ${rider2Token}`);

    expect(res.status).toBe(403);
  });

  test('403 when a customer requests offers', async () => {
    const res = await request(app)
      .get(`/api/riders/${rider1Id}/offers`)
      .set('Authorization', `Bearer ${customerToken}`);

    expect(res.status).toBe(403);
  });

  test('401 without token', async () => {
    const res = await request(app).get(`/api/riders/${rider1Id}/offers`);
    expect(res.status).toBe(401);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. POST /api/riders/:id/offers/:offerId/accept
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/riders/:id/offers/:offerId/accept', () => {
  beforeEach(async () => {
    await redis.del(`riders:offers:${rider1Id}`, `riders:offers:${rider2Id}`);
    await redis.srem('riders:offers:index', rider1Id, rider2Id);
  });

  test('runs the accept logic and returns the assigned order', async () => {
    const orderId = await createTestOrder();
    await testDb.query(
      `UPDATE orders SET status = 'READY', pickup_lat = $1, pickup_lng = $2 WHERE id = $3`,
      [BASE_LAT, BASE_LNG, orderId]
    );
    const offerId = await insertPendingOffer(orderId, rider1Id, 30);

    const res = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(orderId);
    expect(res.body.rider_id).toBe(rider1Id);
    const offers = await request(app)
      .get(`/api/riders/${rider1Id}/offers`)
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(offers.body.offers).toEqual([]);

    const repeated = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(repeated.status).toBe(200);
    expect(repeated.body.id).toBe(orderId);
  });

  test('expired offers return 409', async () => {
    const orderId = await createTestOrder();
    await testDb.query(
      `UPDATE orders SET status = 'READY' WHERE id = $1`, [orderId]
    );
    const offerId = await insertPendingOffer(orderId, rider1Id, -60);

    const res = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
  });

  test('another rider receives 403', async () => {
    const orderId = await createTestOrder();
    await testDb.query(
      `UPDATE orders SET status = 'READY' WHERE id = $1`, [orderId]
    );
    const offerId = await insertPendingOffer(orderId, rider1Id, 30);

    const res = await request(app)
      .post(`/api/riders/${rider2Id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider2Token}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('400 on malformed offer UUID route parameter', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/offers/not-a-uuid/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /api/riders/:id/offers/:offerId/decline', () => {
  beforeEach(async () => {
    await redis.del(`riders:offers:${rider1Id}`, `riders:offers:${rider2Id}`);
    await redis.srem('riders:offers:index', rider1Id, rider2Id);
  });

  test('rejects the offer, removes it from Redis, and returns it to dispatch', async () => {
    const orderId = await createTestOrder();
    await testDb.query(
      `UPDATE orders SET status = 'READY', pickup_lat = $1, pickup_lng = $2 WHERE id = $3`,
      [BASE_LAT, BASE_LNG, orderId]
    );
    const offerId = await insertPendingOffer(orderId, rider1Id, 30);

    const response = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offerId}/decline`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      offer_id: offerId,
      order_id: orderId,
      status: 'REJECTED',
    });
    const offer = await testDb.query('SELECT status FROM offers WHERE id = $1', [offerId]);
    expect(offer.rows[0].status).toBe('REJECTED');
    const cached = await request(app)
      .get(`/api/riders/${rider1Id}/offers`)
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(cached.body.offers).toEqual([]);
  });
});

describe('cancelling an order removes its offers from rider cache', () => {
  test('expires pending offers and removes their cached offer entry', async () => {
    const orderId = await createTestOrder();
    await testDb.query(
      `UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`,
      [orderId]
    );
    const offerId = await insertPendingOffer(orderId, rider1Id, 30);

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED' });

    expect(response.status).toBe(200);
    let cachedOffers = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const cached = await request(app)
        .get(`/api/riders/${rider1Id}/offers`)
        .set('Authorization', `Bearer ${rider1Token}`);
      cachedOffers = cached.body.offers;
      if (cachedOffers.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(cachedOffers).toEqual([]);
    const offer = await testDb.query(
      'SELECT status FROM offers WHERE id = $1',
      [offerId]
    );
    expect(offer.rows[0].status).toBe('EXPIRED');
  });
});

// ── DB helpers ────────────────────────────────────────────────────────────────

async function createTestOrder() {
  const { rows } = await testDb.query(
    `INSERT INTO orders
       (customer_id, restaurant_id, items, total, drop_lat, drop_lng)
     VALUES ($1, $2, '[]', 100, 12.98, 77.60)
     RETURNING id`,
    [customerId, restaurantId]
  );
  return rows[0].id;
}

async function insertPendingOffer(orderId, riderId, expiresOffsetSeconds = 30) {
  const { rows } = await testDb.query(
    `INSERT INTO offers (order_id, rider_id, status, expires_at)
     VALUES ($1, $2, 'PENDING', now() + ($3 || ' seconds')::interval)
     RETURNING id, expires_at`,
    [orderId, riderId, expiresOffsetSeconds]
  );
  await require('../src/modules/riders/offerCache').cacheRiderOffer(
    riderId,
    rows[0].id,
    orderId,
    rows[0].expires_at
  );
  return rows[0].id;
}

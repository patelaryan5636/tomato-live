'use strict';

/**
 * Dispatch integration tests (G1 — race tests).
 *
 * Uses direct service calls (no HTTP) to avoid HTTP overhead on remote DB.
 * The race test fires 50 concurrent acceptOffer() calls to prove the
 * "no double assignment" guarantee.
 */

const request    = require('supertest');
const testDb     = require('./helpers/testDb');
const testRedis  = require('./helpers/testRedis');
const { getApp } = require('./helpers/testApp');

let app;
let redis;

let tryCreateOffer, acceptOffer, addToDispatchSet,
    removeFromDispatchSet, rebuildDispatchSet, PENDING_DISPATCH_KEY,
      DISPATCH_ROUNDS_KEY;
let sweepDispatchPending, enqueueDispatchBatchSpy;

let customerId, restaurantId, rider1Id, rider2Id;
let rider1Token, rider2Token, restaurantToken;
let adminToken;

const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

beforeAll(async () => {
  await testDb.setup();
  redis = await testRedis.connect();

  const queue = require('../src/queue/index');
  enqueueDispatchBatchSpy = jest.spyOn(queue, 'enqueueDispatchBatch').mockResolvedValue([]);
  const { signToken } = require('../src/modules/auth/jwt');
  adminToken = signToken({ id: '00000000-0000-0000-0000-000000000001', role: 'admin' });

  app = getApp();

  // Load after DB patch
  ({ tryCreateOffer, acceptOffer, addToDispatchSet,
     removeFromDispatchSet, rebuildDispatchSet, PENDING_DISPATCH_KEY,
     DISPATCH_ROUNDS_KEY }
    = require('../src/modules/dispatch/service'));
  ({ sweepDispatchPending } = require('../src/modules/dispatch/sweeper'));

  let r;
  r = await request(app).post('/api/auth/register').send({
    email: 'dc_cust@t.com', password: 'password1', role: 'customer',
    name: 'DCCust', lat: BASE_LAT + 0.05, lng: BASE_LNG + 0.05,
  });
  customerId = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'dc_rest@t.com', password: 'password1', role: 'restaurant',
    name: 'DCRest', lat: BASE_LAT, lng: BASE_LNG,
  });
  restaurantToken = r.body.token; restaurantId = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'dc_rider1@t.com', password: 'password1', role: 'rider',
    name: 'DCRider1', capacity: 2,
  });
  rider1Token = r.body.token; rider1Id = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'dc_rider2@t.com', password: 'password1', role: 'rider',
    name: 'DCRider2', capacity: 2,
  });
  rider2Token = r.body.token; rider2Id = r.body.user.id;
}, 60000);

afterAll(async () => {
  try {
    if (redis) {
      await redis.del('riders:geo');
      await redis.del('riders:lastseen');
      await redis.del(PENDING_DISPATCH_KEY, DISPATCH_ROUNDS_KEY, 'dispatch:queued');
    }
  } finally {
    try {
      if (enqueueDispatchBatchSpy) enqueueDispatchBatchSpy.mockRestore();
      await testRedis.disconnect();
    } finally {
      await testDb.teardown();
    }
  }
}, 180000); // allow cleanup to finish after remote-database races

// ── Helpers ───────────────────────────────────────────────────────────────────

async function createReadyOrder() {
  const { rows } = await testDb.query(
    `INSERT INTO orders
       (customer_id, restaurant_id, items, total,
        payment_status, status, pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, '[]', 200, 'PAID', 'READY', $3, $4, $5, $6)
     RETURNING id`,
    [customerId, restaurantId,
     BASE_LAT, BASE_LNG,
     BASE_LAT + 0.05, BASE_LNG + 0.05]
  );
  return rows[0].id;
}

async function insertOffer(orderId, riderId, expiresOffset = 30) {
  const { rows } = await testDb.query(
    `INSERT INTO offers (order_id, rider_id, status, expires_at, dispatch_round)
     VALUES ($1, $2, 'PENDING', now() + ($3 || ' seconds')::interval, $4)
     RETURNING id`,
    [orderId, riderId, expiresOffset, 0]
  );
  return rows[0].id;
}

async function seedRiderLocation(riderId, offset = 0) {
  const now = Math.floor(Date.now() / 1000);
  await redis.geoadd('riders:geo', BASE_LNG + offset, BASE_LAT + offset, riderId);
  await redis.zadd('riders:lastseen', now, riderId);
}

async function resetRider(riderId) {
  await testDb.query(`UPDATE riders SET active_count = 0 WHERE id = $1`, [riderId]);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. tryCreateOffer
// ═══════════════════════════════════════════════════════════════════════════════

describe('tryCreateOffer()', () => {
  beforeEach(async () => {
    await redis.del('riders:geo');
    await redis.del('riders:lastseen');
    await testDb.query(
      `UPDATE offers SET status = 'EXPIRED' WHERE status = 'PENDING'`
    );
    await testDb.query(
      `UPDATE orders SET status = 'CANCELLED', rider_id = NULL WHERE status = 'READY'`
    );
  });

  test('creates an offer for the nearest online rider', async () => {
    const orderId = await createReadyOrder();
    await seedRiderLocation(rider1Id);

    const result = await tryCreateOffer(orderId, 0);
    expect(result.offered).toBe(true);
    expect(result.riderId).toBe(rider1Id);

    const { rows } = await testDb.query(
      `SELECT status FROM offers WHERE id = $1`, [result.offerId]
    );
    expect(rows[0].status).toBe('PENDING');
  });

  test('returns NO_RIDER when no riders are online', async () => {
    const orderId = await createReadyOrder();
    const result = await tryCreateOffer(orderId, 0);
    expect(result.offered).toBe(false);
    expect(result.reason).toBe('NO_RIDER');
  });

  test('returns NOT_READY when order is not in READY state', async () => {
    const { rows } = await testDb.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng)
       VALUES ($1, $2, '[]', 100, 12.98, 77.60) RETURNING id`,
      [customerId, restaurantId]
    );
    await seedRiderLocation(rider1Id);
    const result = await tryCreateOffer(rows[0].id, 0);
    expect(result.offered).toBe(false);
    expect(result.reason).toBe('NOT_READY');
  });

  test('skips already-offered rider; returns ALL_TRIED when all tried', async () => {
    const orderId = await createReadyOrder();
    await seedRiderLocation(rider1Id);

    const first = await tryCreateOffer(orderId, 0);
    expect(first.offered).toBe(true);

    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE id = $1`, [first.offerId]);
    await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);

    const second = await tryCreateOffer(orderId, 0);
    expect(second.offered).toBe(false);
    expect(second.reason).toBe('ALL_TRIED');
  });

  test('a rider can be offered the order again in a new round', async () => {
    const orderId = await createReadyOrder();
    await seedRiderLocation(rider1Id);

    const first = await tryCreateOffer(orderId, 0);
    expect(first.offered).toBe(true);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE id = $1`, [first.offerId]);

    const nextRound = await tryCreateOffer(orderId, 1);
    expect(nextRound.offered).toBe(true);
    expect(nextRound.riderId).toBe(rider1Id);

    const { rows } = await testDb.query(
      'SELECT dispatch_round FROM offers WHERE id = $1',
      [nextRound.offerId]
    );
    expect(rows[0].dispatch_round).toBe(1);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  });

  test('two workers cannot create two offers for the same order', async () => {
    const orderId = await createReadyOrder();
    await seedRiderLocation(rider1Id);

    const results = await Promise.all([
      tryCreateOffer(orderId, 0),
      tryCreateOffer(orderId, 0),
    ]);

    expect(results.filter((result) => result.offered)).toHaveLength(1);
    const { rows } = await testDb.query(
      `SELECT COUNT(*) FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId]
    );
    expect(parseInt(rows[0].count, 10)).toBe(1);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  });

  test('respects rider capacity', async () => {
    const orderId = await createReadyOrder();
    await seedRiderLocation(rider1Id);
    await testDb.query(`UPDATE riders SET active_count = 2 WHERE id = $1`, [rider1Id]);

    const result = await tryCreateOffer(orderId, 0);
    expect(result.offered).toBe(false);
    await resetRider(rider1Id);
  });

  test('older waiting order is offered before a newer one', async () => {
    const olderOrder = await createReadyOrder();
    const newerOrder = await createReadyOrder();
    await testDb.query(
      `UPDATE orders SET created_at = now() - interval '2 minutes' WHERE id = $1`,
      [olderOrder]
    );
    await seedRiderLocation(rider1Id);

    const newerAttempt = await tryCreateOffer(newerOrder, 0);
    expect(newerAttempt).toMatchObject({
      offered: false,
      reason: 'WAITING_FOR_OLDER_ORDER',
    });
    const olderAttempt = await tryCreateOffer(olderOrder, 0);
    expect(olderAttempt.offered).toBe(true);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE id = $1`, [olderAttempt.offerId]);
  });

  test('widens dispatch radius as waiting orders exceed free online riders', async () => {
    const orderIds = await Promise.all([
      createReadyOrder(),
      createReadyOrder(),
      createReadyOrder(),
    ]);
    await seedRiderLocation(rider1Id);

    const { getSurgeState } = require('../src/modules/dispatch/bonus');
    const surge = await getSurgeState();
    expect(surge).toMatchObject({
      level: 2,
      radius_km: 12,
      waiting_orders: 3,
      free_riders: 1,
    });

    const distantLat = BASE_LAT + 0.09;
    await testDb.query(
      `UPDATE orders SET created_at = now() - interval '1 minute' WHERE id = $1`,
      [orderIds[0]]
    );
    await redis.geoadd('riders:geo', BASE_LNG, distantLat, rider1Id);
    const result = await tryCreateOffer(orderIds[0], 0);
    expect(result.offered).toBe(true);
    expect(result.riderId).toBe(rider1Id);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE id = $1`, [result.offerId]);
  });

  test('admin bonus status reports enabled features and current surge level', async () => {
    const orderIds = await Promise.all([createReadyOrder(), createReadyOrder()]);
    await seedRiderLocation(rider1Id);

    const res = await request(app)
      .get('/api/admin/bonus-status')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.features).toEqual({
      rate_limiting: true,
      surge_aware_assignment: true,
      batching: true,
    });
    expect(res.body.surge_level).toBe(1);
    expect(res.body.surge).toMatchObject({ level: 1, radius_km: 8 });
    const forbidden = await request(app)
      .get('/api/admin/bonus-status')
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(forbidden.status).toBe(403);

    await testDb.query(
      `UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1::uuid[])`,
      [orderIds]
    );
  });
});

describe('batching', () => {
  beforeEach(async () => {
    await redis.del('riders:geo');
    await redis.del('riders:lastseen');
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE status = 'PENDING'`);
    await testDb.query(
      `UPDATE orders SET status = 'CANCELLED', rider_id = NULL WHERE status = 'READY'`
    );
    await resetRider(rider1Id);
  });

  async function assignFirstOrder() {
    const orderId = await createReadyOrder();
    await seedRiderLocation(rider1Id);
    const offered = await tryCreateOffer(orderId, 0);
    expect(offered.offered).toBe(true);
    await acceptOffer(offered.offerId, rider1Id);
    return orderId;
  }

  test('assigns a second order only when pickups and directions are compatible', async () => {
    const firstOrder = await assignFirstOrder();
    const { rows } = await testDb.query(
      `INSERT INTO orders
         (customer_id, restaurant_id, items, total, payment_status, status,
          pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1, $2, '[]', 100, 'PAID', 'READY', $3, $4, $5, $6)
       RETURNING id`,
      [customerId, restaurantId, BASE_LAT + 0.002, BASE_LNG,
        BASE_LAT + 0.052, BASE_LNG]
    );
    const secondOrder = rows[0].id;

    const secondOffer = await tryCreateOffer(secondOrder, 0);
    expect(secondOffer.offered).toBe(true);
    expect(secondOffer.riderId).toBe(rider1Id);
    await acceptOffer(secondOffer.offerId, rider1Id);

    const { rows: riderRows } = await testDb.query(
      'SELECT active_count, capacity FROM riders WHERE id = $1',
      [rider1Id]
    );
    expect(riderRows[0].active_count).toBe(2);
    expect(riderRows[0].active_count).toBeLessThanOrEqual(riderRows[0].capacity);

    await resetRider(rider1Id);
    await testDb.query(
      `UPDATE orders SET status = 'CANCELLED', rider_id = NULL
       WHERE id = ANY($1::uuid[])`,
      [[firstOrder, secondOrder]]
    );
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = ANY($1::uuid[])`,
      [[firstOrder, secondOrder]]);
  });

  test('rejects batching when pickups are over 1 km apart', async () => {
    const firstOrder = await assignFirstOrder();
    const { rows } = await testDb.query(
      `INSERT INTO orders
         (customer_id, restaurant_id, items, total, payment_status, status,
          pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1, $2, '[]', 100, 'PAID', 'READY', $3, $4, $5, $6)
       RETURNING id`,
      [customerId, restaurantId, BASE_LAT + 0.02, BASE_LNG,
        BASE_LAT + 0.07, BASE_LNG]
    );
    const result = await tryCreateOffer(rows[0].id, 0);
    expect(result).toMatchObject({ offered: false, reason: 'BATCH_INCOMPATIBLE' });
    await resetRider(rider1Id);
    await testDb.query(
      `UPDATE orders SET status = 'CANCELLED', rider_id = NULL WHERE id = $1`,
      [firstOrder]
    );
  });

  test('rejects batching when delivery directions differ', async () => {
    const firstOrder = await assignFirstOrder();
    const { rows } = await testDb.query(
      `INSERT INTO orders
         (customer_id, restaurant_id, items, total, payment_status, status,
          pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1, $2, '[]', 100, 'PAID', 'READY', $3, $4, $5, $6)
       RETURNING id`,
      [customerId, restaurantId, BASE_LAT + 0.002, BASE_LNG,
        BASE_LAT - 0.05, BASE_LNG]
    );
    const result = await tryCreateOffer(rows[0].id, 0);
    expect(result).toMatchObject({ offered: false, reason: 'BATCH_INCOMPATIBLE' });
    await resetRider(rider1Id);
    await testDb.query(
      `UPDATE orders SET status = 'CANCELLED', rider_id = NULL WHERE id = $1`,
      [firstOrder]
    );
  });

  test('accept rejects a manually inserted incompatible second offer', async () => {
    const firstOrder = await assignFirstOrder();
    const { rows } = await testDb.query(
      `INSERT INTO orders
         (customer_id, restaurant_id, items, total, payment_status, status,
          pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1, $2, '[]', 100, 'PAID', 'READY', $3, $4, $5, $6)
       RETURNING id`,
      [customerId, restaurantId, BASE_LAT + 0.002, BASE_LNG,
        BASE_LAT - 0.05, BASE_LNG]
    );
    const secondOrder = rows[0].id;
    const offerId = await insertOffer(secondOrder, rider1Id, 30);

    await expect(acceptOffer(offerId, rider1Id))
      .rejects.toMatchObject({ status: 409, code: 'BATCH_INCOMPATIBLE' });

    await resetRider(rider1Id);
    await testDb.query(
      `UPDATE orders SET status = 'CANCELLED', rider_id = NULL
       WHERE id = ANY($1::uuid[])`,
      [[firstOrder, secondOrder]]
    );
    await testDb.query(
      `UPDATE offers SET status = 'EXPIRED' WHERE order_id = ANY($1::uuid[])`,
      [[firstOrder, secondOrder]]
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. acceptOffer
// ═══════════════════════════════════════════════════════════════════════════════

describe('acceptOffer()', () => {
  const { formatOrder } = require('../src/modules/orders/service');

  test('assigns rider to order and increments active_count', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 30);

    const row = await acceptOffer(offerId, rider1Id);
    expect(formatOrder(row).rider_id).toBe(rider1Id);

    const { rows } = await testDb.query(
      'SELECT active_count FROM riders WHERE id = $1', [rider1Id]
    );
    expect(rows[0].active_count).toBeGreaterThanOrEqual(1);

    await resetRider(rider1Id);
    await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  });

  test('offer becomes ACCEPTED', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 30);
    await acceptOffer(offerId, rider1Id);

    const { rows } = await testDb.query(
      'SELECT status FROM offers WHERE id = $1', [offerId]
    );
    expect(rows[0].status).toBe('ACCEPTED');

    await resetRider(rider1Id);
    await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  });

  test('expired offer → 409 OFFER_EXPIRED', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, -10);
    await expect(acceptOffer(offerId, rider1Id))
      .rejects.toMatchObject({ status: 409, code: 'OFFER_EXPIRED' });
  });

  test('wrong rider → 403 FORBIDDEN', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 30);
    await expect(acceptOffer(offerId, rider2Id))
      .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  test('same rider accepting twice → idempotent, no error', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 30);
    await acceptOffer(offerId, rider1Id);
    await expect(acceptOffer(offerId, rider1Id)).resolves.toBeDefined();

    await resetRider(rider1Id);
    await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. HTTP accept endpoint
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/riders/:id/offers/:offerId/accept — HTTP', () => {
  test('200 with order body on valid accept', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 30);

    const res = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(orderId);
    expect(res.body.rider_id).toBe(rider1Id);

    await resetRider(rider1Id);
    await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  });

  test('409 on expired offer', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, -10);

    const res = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
  });

  test('403 when different rider uses correct URL', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 30);

    const res = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider2Token}`);

    expect(res.status).toBe(403);
  });

  test('401 without token', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/offers/some-id/accept`);
    expect(res.status).toBe(401);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. Concurrency race tests
// ═══════════════════════════════════════════════════════════════════════════════

describe('Concurrency race — no double assignment', () => {
  /**
   * Warm the connection pool before race tests.
   *
   * Neon's serverless compute sleeps between requests. Opening 20 connections
   * one-by-one inside each test call causes repeated 3-5 s cold-start cycles
   * when 50 goroutines fight for slots. We pre-open the full pool here so
   * all 20 connections are TLS-handshaked and warm before the race starts.
   * Each connection runs SET search_path (via testDb.connect) and SELECT 1,
   * then is immediately released back to the pool.
   */
  beforeAll(async () => {
    const POOL_SIZE = 20;
    const conns = await Promise.all(
      Array.from({ length: POOL_SIZE }, () => testDb.query('SELECT 1'))
    );
    // conns are already released (testDb.query releases in finally)
  }, 60000); // 60 s is enough to wake Neon and open 20 connections

  /**
   * 50 concurrent acceptOffer() calls on the same offer.
   * With 7 DB round-trips per call and a warm pool, this completes in
   * ~20–40 s over Neon (vs 60+ s before the optimisation).
   * On local CI Postgres it completes in <3 s.
   */
  test('50 concurrent accepts: exactly one succeeds, DB stays consistent', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 300); // 5 min window

    const start = Date.now();
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => acceptOffer(offerId, rider1Id))
    );
    const elapsed = Date.now() - start;
    console.log(`Race test elapsed: ${elapsed}ms`);

    // All results must be fulfilled (idempotent) or rejected with known code
    const unexpected = results.filter(
      (r) => r.status === 'rejected' && ![409, 403, 404].includes(r.reason?.status)
    );
    expect(unexpected).toHaveLength(0);

    // DB: exactly one ACCEPTED offer
    const { rows: offerRows } = await testDb.query(
      `SELECT COUNT(*) FROM offers WHERE order_id = $1 AND status = 'ACCEPTED'`, [orderId]
    );
    expect(parseInt(offerRows[0].count)).toBe(1);

    // DB: exactly one rider assigned
    const { rows: orderRows } = await testDb.query(
      'SELECT rider_id FROM orders WHERE id = $1', [orderId]
    );
    expect(orderRows[0].rider_id).toBe(rider1Id);

    await resetRider(rider1Id);
    await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  }, 180000); // 3 min — generous for Neon; local CI completes in <5 s

  /**
   * 20 orders, rider capacity = 2: active_count must never exceed capacity.
   * This is the spec's "no rider may take more than capacity" guarantee.
   */
  test('20 orders assigned to one rider (capacity 2): active_count never exceeds capacity', async () => {
    // Create 20 READY orders
    const orderIds = await Promise.all(
      Array.from({ length: 20 }, () => createReadyOrder())
    );

    // Create one PENDING offer per order for rider1
    // Insert sequentially — each must be the only PENDING offer for its order
    const offerIds = [];
    for (const orderId of orderIds) {
      const offerId = await insertOffer(orderId, rider1Id, 300);
      offerIds.push({ orderId, offerId });
    }

    // Accept all 20 concurrently
    const results = await Promise.allSettled(
      offerIds.map(({ offerId }) => acceptOffer(offerId, rider1Id))
    );

    // Count acceptances
    const accepted = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r) => r.status === 'rejected' && r.reason?.code === 'RIDER_AT_CAPACITY'
    );

    // With capacity = 2, exactly 2 should succeed; 18 should fail with RIDER_AT_CAPACITY
    expect(accepted.length).toBe(2);
    expect(rejected.length).toBe(18);

    // DB: active_count must equal capacity (2), never exceed it
    const { rows } = await testDb.query(
      'SELECT active_count, capacity FROM riders WHERE id = $1', [rider1Id]
    );
    expect(rows[0].active_count).toBe(rows[0].capacity);
    expect(rows[0].active_count).toBeLessThanOrEqual(rows[0].capacity);

    // Reset
    await resetRider(rider1Id);
    for (const { orderId } of offerIds) {
      await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);
      await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
    }
  }, 180000);

  test('partial unique index prevents two simultaneous PENDING offers for same order', async () => {
    const orderId = await createReadyOrder();
    await insertOffer(orderId, rider1Id, 60);

    let threw = false;
    try {
      await testDb.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', now() + interval '60 seconds')`,
        [orderId, rider2Id]
      );
    } catch (err) {
      threw = true;
      expect(err.code).toBe('23505');
    }
    expect(threw).toBe(true);

    const { rows } = await testDb.query(
      `SELECT COUNT(*) FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]
    );
    expect(parseInt(rows[0].count)).toBe(1);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. Safety-net
// ═══════════════════════════════════════════════════════════════════════════════

describe('dispatch:pending safety-net set', () => {
  test('add and remove work correctly', async () => {
    const id = `test-${Date.now()}`;
    await addToDispatchSet(id);
    expect(await redis.smembers(PENDING_DISPATCH_KEY)).toContain(id);
    await removeFromDispatchSet(id);
    expect(await redis.smembers(PENDING_DISPATCH_KEY)).not.toContain(id);
  }, 180000);

  test('empty safety-net sweep does not query Postgres', async () => {
    const db = require('../src/db/index');
    await redis.del(PENDING_DISPATCH_KEY);
    await redis.del(DISPATCH_ROUNDS_KEY);
    enqueueDispatchBatchSpy.mockClear();
    const query = jest.spyOn(db, 'query');
    try {
      await sweepDispatchPending();
      expect(query).not.toHaveBeenCalled();
      expect(enqueueDispatchBatchSpy).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  }, 180000);

  test('safety-net reuses each order current round when re-enqueueing', async () => {
    const orderId = await createReadyOrder();
    const now = Math.floor(Date.now() / 1000);
    const previousLastSeen = await redis.zscore('riders:lastseen', rider1Id);
    await redis.del(PENDING_DISPATCH_KEY, DISPATCH_ROUNDS_KEY, 'dispatch:queued');
    await redis.zadd('riders:lastseen', now, rider1Id);
    await redis.sadd(PENDING_DISPATCH_KEY, orderId);
    await redis.hset(DISPATCH_ROUNDS_KEY, orderId, 3);
    enqueueDispatchBatchSpy.mockClear();

    expect(await redis.zscore('riders:lastseen', rider1Id)).not.toBeNull();
    expect(await redis.smembers(PENDING_DISPATCH_KEY)).toContain(orderId);
    expect(await redis.smembers('dispatch:queued')).toEqual([]);
    const pendingOrder = await testDb.query(
      'SELECT status, rider_id FROM orders WHERE id = $1',
      [orderId]
    );
    expect(pendingOrder.rows[0]).toMatchObject({ status: 'READY', rider_id: null });

    await expect(sweepDispatchPending()).resolves.toBe(1);

    expect(enqueueDispatchBatchSpy).toHaveBeenCalledTimes(1);
    expect(enqueueDispatchBatchSpy).toHaveBeenCalledWith([
      { orderId, attemptRound: 3 },
    ]);
    await redis.del(PENDING_DISPATCH_KEY, DISPATCH_ROUNDS_KEY);
    if (previousLastSeen) {
      await redis.zadd('riders:lastseen', previousLastSeen, rider1Id);
    } else {
      await redis.zrem('riders:lastseen', rider1Id);
    }
  }, 180000);

  test('startup rebuild restores waiting orders but omits live offers', async () => {
    const waitingOrderId = await createReadyOrder();
    const offeredOrderId = await createReadyOrder();
    await insertOffer(offeredOrderId, rider1Id, 30);
    await redis.del(PENDING_DISPATCH_KEY);
    await redis.sadd(PENDING_DISPATCH_KEY, 'stale-order');

    await rebuildDispatchSet();

    const members = await redis.smembers(PENDING_DISPATCH_KEY);
    expect(members).toContain(waitingOrderId);
    expect(members).not.toContain(offeredOrderId);
    expect(members).not.toContain('stale-order');
    expect(await redis.hget(DISPATCH_ROUNDS_KEY, waitingOrderId)).toBe('0');
    expect(await redis.hget(DISPATCH_ROUNDS_KEY, offeredOrderId)).toBeNull();
    await redis.del(PENDING_DISPATCH_KEY, DISPATCH_ROUNDS_KEY);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [offeredOrderId]);
  }, 180000);

  test('acceptOffer removes the order from dispatch:pending', async () => {
    const orderId = await createReadyOrder();
    await addToDispatchSet(orderId);
    const offerId = await insertOffer(orderId, rider1Id, 30);

    await acceptOffer(offerId, rider1Id);

    expect(await redis.smembers(PENDING_DISPATCH_KEY)).not.toContain(orderId);
    expect(await redis.hget(DISPATCH_ROUNDS_KEY, orderId)).toBeNull();

    await resetRider(rider1Id);
    await testDb.query(`UPDATE orders SET rider_id = NULL WHERE id = $1`, [orderId]);
    await testDb.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
  }, 180000);

  test('cancelling an unassigned order expires its pending offer', async () => {
    const orderId = await createReadyOrder();
    const offerId = await insertOffer(orderId, rider1Id, 30);
    const { updateOrderStatus } = require('../src/modules/orders/service');

    await updateOrderStatus(orderId, 'CANCELLED', {
      id: '00000000-0000-0000-0000-000000000001',
      role: 'admin',
    });

    const { rows } = await testDb.query(
      'SELECT status FROM offers WHERE id = $1',
      [offerId]
    );
    expect(rows[0].status).toBe('EXPIRED');
  }, 180000);
});

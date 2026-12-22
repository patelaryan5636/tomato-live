'use strict';

const crypto  = require('crypto');
const request = require('supertest');
const testDb  = require('./helpers/testDb');
const { getApp } = require('./helpers/testApp');

let app;

// ── Test actors ───────────────────────────────────────────────────────────────
let customerToken, restaurantToken, restaurantId, customerId;
const ITEM = { name: 'Dosa', price: 100, quantity: 2 }; // total = 200
const DROP = { lat: 12.98, lng: 77.60 };
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

beforeAll(async () => {
  await testDb.setup();
  app = getApp();

  let r = await request(app).post('/api/auth/register').send({
    email: 'pay_cust@t.com', password: 'password1', role: 'customer',
    name: 'PayCust', lat: DROP.lat, lng: DROP.lng,
  });
  customerToken = r.body.token; customerId = r.body.user.id;

  r = await request(app).post('/api/auth/register').send({
    email: 'pay_rest@t.com', password: 'password1', role: 'restaurant',
    name: 'PayRest', lat: 12.97, lng: 77.59,
  });
  restaurantToken = r.body.token; restaurantId = r.body.user.id;
}, 30000);

afterAll(async () => { await testDb.teardown(); }, 15000);

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Build a valid X-Signature header.
 * @param {string|Buffer} rawBody  - The exact bytes that will be sent
 * @param {number} [tOverride]     - Override unix timestamp (for expiry tests)
 */
function sign(rawBody, secret = SECRET, tOverride) {
  const t = tOverride ?? Math.floor(Date.now() / 1000);
  const payload = `${t}.${rawBody.toString()}`;
  const v1 = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Place an order and return its id */
async function placeOrder(key) {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', key)
    .send({ restaurant_id: restaurantId, items: [ITEM], drop: DROP });
  return res.body.id;
}

/** Build the JSON body string for a payment webhook */
function webhookBody(orderId, amount, eventId) {
  return JSON.stringify({
    id:   eventId || `evt_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
}

/** POST to /api/payments/webhook with a valid signature */
async function sendWebhook(body, sigHeader) {
  return request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', sigHeader ?? sign(body))
    .send(body);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. Valid webhook
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/payments/webhook — valid', () => {
  test('returns 200 {received:true, duplicate:false} and sets payment_status=PAID', async () => {
    const orderId = await placeOrder(`pay-valid-${Date.now()}`);
    const body = webhookBody(orderId, 200); // 200 = ITEM.price * ITEM.quantity

    const res = await sendWebhook(body);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    expect(res.body.duplicate).toBe(false);

    // Verify DB updated
    const { rows } = await testDb.query(
      'SELECT payment_status FROM orders WHERE id = $1', [orderId]
    );
    expect(rows[0].payment_status).toBe('PAID');
  });

  test('webhook_events row is inserted', async () => {
    const orderId = await placeOrder(`pay-ev-${Date.now()}`);
    const evtId = `evt_dbcheck_${Date.now()}`;
    const body = webhookBody(orderId, 200, evtId);

    await sendWebhook(body);

    const { rows } = await testDb.query(
      'SELECT * FROM webhook_events WHERE event_id = $1', [evtId]
    );
    expect(rows.length).toBe(1);
    expect(rows[0].order_id).toBe(orderId);
  });

  test('order_event PAYMENT_RECEIVED is logged', async () => {
    const orderId = await placeOrder(`pay-log-${Date.now()}`);
    const body = webhookBody(orderId, 200);

    await sendWebhook(body);

    const { rows } = await testDb.query(
      `SELECT event FROM order_events WHERE order_id = $1 AND event = 'PAYMENT_RECEIVED'`,
      [orderId]
    );
    expect(rows.length).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. Duplicate event (idempotency)
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/payments/webhook — duplicate event', () => {
  test('second call with same event_id returns 200 {received:true, duplicate:true}', async () => {
    const orderId = await placeOrder(`pay-dup-${Date.now()}`);
    const evtId = `evt_dup_${Date.now()}`;
    const body = webhookBody(orderId, 200, evtId);

    const first  = await sendWebhook(body);
    const second = await sendWebhook(body);

    expect(first.status).toBe(200);
    expect(first.body.duplicate).toBe(false);

    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect(second.body.received).toBe(true);
  });

  test('DB has exactly one webhook_events row after two identical calls', async () => {
    const orderId = await placeOrder(`pay-dup2-${Date.now()}`);
    const evtId = `evt_dup2_${Date.now()}`;
    const body = webhookBody(orderId, 200, evtId);

    await sendWebhook(body);
    await sendWebhook(body);

    const { rows } = await testDb.query(
      'SELECT COUNT(*) FROM webhook_events WHERE event_id = $1', [evtId]
    );
    expect(parseInt(rows[0].count)).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. Signature failures — all must return 401
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/payments/webhook — signature failures', () => {
  test('missing X-Signature header → 401 MISSING_SIGNATURE', async () => {
    const orderId = await placeOrder(`pay-nosig-${Date.now()}`);
    const body = webhookBody(orderId, 200);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(body); // no X-Signature

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_SIGNATURE');
  });

  test('wrong secret → 401 INVALID_SIGNATURE', async () => {
    const orderId = await placeOrder(`pay-badsig-${Date.now()}`);
    const body = webhookBody(orderId, 200);
    const badSig = sign(body, 'wrong_secret');

    const res = await sendWebhook(body, badSig);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
  });

  test('tampered body (signature computed on different body) → 401', async () => {
    const orderId = await placeOrder(`pay-tamper-${Date.now()}`);
    const originalBody = webhookBody(orderId, 200);
    const tamperedBody = webhookBody(orderId, 999); // different amount
    const sigOnOriginal = sign(originalBody); // sig computed on original

    // Send tampered body with signature that was computed on a different payload
    const res = await sendWebhook(tamperedBody, sigOnOriginal);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
  });

  test('malformed signature (no t= field) → 401 INVALID_SIGNATURE', async () => {
    const orderId = await placeOrder(`pay-malsig-${Date.now()}`);
    const body = webhookBody(orderId, 200);

    const res = await sendWebhook(body, 'v1=deadbeef');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
  });

  test('old timestamp (> 300 s ago) → 401 SIGNATURE_EXPIRED', async () => {
    const orderId = await placeOrder(`pay-old-${Date.now()}`);
    const body = webhookBody(orderId, 200);
    const oldT = Math.floor(Date.now() / 1000) - 400; // 400 s in the past
    const staleSig = sign(body, SECRET, oldT);

    const res = await sendWebhook(body, staleSig);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SIGNATURE_EXPIRED');
  });

  test('future timestamp (> 300 s ahead) → 401 SIGNATURE_EXPIRED', async () => {
    const orderId = await placeOrder(`pay-future-${Date.now()}`);
    const body = webhookBody(orderId, 200);
    const futureT = Math.floor(Date.now() / 1000) + 400; // 400 s in the future
    const futureSig = sign(body, SECRET, futureT);

    const res = await sendWebhook(body, futureSig);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SIGNATURE_EXPIRED');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. Amount mismatch → 422
// ═══════════════════════════════════════════════════════════════════════════════

describe('POST /api/payments/webhook — amount mismatch', () => {
  test('amount ≠ order total → 422 AMOUNT_MISMATCH', async () => {
    const orderId = await placeOrder(`pay-amt-${Date.now()}`);
    const body = webhookBody(orderId, 999); // order total is 200

    const res = await sendWebhook(body);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');
  });

  test('order remains PENDING after amount mismatch', async () => {
    const orderId = await placeOrder(`pay-amtdb-${Date.now()}`);
    const body = webhookBody(orderId, 999);

    await sendWebhook(body);

    const { rows } = await testDb.query(
      'SELECT payment_status FROM orders WHERE id = $1', [orderId]
    );
    expect(rows[0].payment_status).toBe('PENDING');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. Restaurant can accept only after payment
// ═══════════════════════════════════════════════════════════════════════════════

describe('Restaurant accept gate — payment_status must be PAID', () => {
  test('accept before payment → 409 PAYMENT_REQUIRED', async () => {
    const orderId = await placeOrder(`pay-gate-before-${Date.now()}`);

    const res = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  test('accept after payment succeeds → 200', async () => {
    const orderId = await placeOrder(`pay-gate-after-${Date.now()}`);
    const body = webhookBody(orderId, 200);

    // Send valid webhook first
    const whRes = await sendWebhook(body);
    expect(whRes.status).toBe(200);
    expect(whRes.body.duplicate).toBe(false);

    // Now restaurant accepts
    const res = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACCEPTED');
    expect(res.body.payment_status).toBe('PAID');
  });

  test('unknown order_id in webhook → 404', async () => {
    const body = webhookBody('00000000-0000-0000-0000-000000000000', 200);
    const res = await sendWebhook(body);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ORDER_NOT_FOUND');
  });
});

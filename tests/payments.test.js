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

// ═══════════════════════════════════════════════════════════════════════════════
// 6. Edge cases (prompt 4 audit)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Webhook edge cases', () => {

  // ── Case 1: wrong-amount event must NOT persist event_id ──────────────────

  test('a wrong-amount event does not save event_id — a later correct event with the same id succeeds', async () => {
    const orderId = await placeOrder(`ec-amt-rollback-${Date.now()}`);
    const evtId = `evt_rollback_${Date.now()}`;

    // First call: wrong amount → 422, transaction rolled back
    const badBody = webhookBody(orderId, 999, evtId);
    const badRes = await sendWebhook(badBody);
    expect(badRes.status).toBe(422);
    expect(badRes.body.error.code).toBe('AMOUNT_MISMATCH');

    // Prove the event_id was NOT saved
    const { rows: before } = await testDb.query(
      'SELECT COUNT(*) FROM webhook_events WHERE event_id = $1', [evtId]
    );
    expect(parseInt(before[0].count)).toBe(0);

    // Second call: same event_id, correct amount → must succeed (not treated as duplicate)
    const goodBody = webhookBody(orderId, 200, evtId);
    const goodRes = await sendWebhook(goodBody);
    expect(goodRes.status).toBe(200);
    expect(goodRes.body.received).toBe(true);
    expect(goodRes.body.duplicate).toBe(false);

    // Order is now PAID
    const { rows: order } = await testDb.query(
      'SELECT payment_status FROM orders WHERE id = $1', [orderId]
    );
    expect(order[0].payment_status).toBe('PAID');
  });

  // ── Case 2: unknown order_id returns standard 404, never 500 ─────────────

  test('unknown order_id: response is standard error envelope, not 500', async () => {
    const body = webhookBody('00000000-0000-0000-0000-000000000099', 200);
    const res = await sendWebhook(body);

    // Must be 404 in the standard error format
    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error).toHaveProperty('code');
    expect(res.body.error).toHaveProperty('message');
    expect(res.body.error).toHaveProperty('details');
    expect(res.status).not.toBe(500);
  });

  // ── Case 3: unsupported event type returns 200 or clean 4xx, never 500 ───

  test('unsupported event type with valid data returns 200 and does nothing', async () => {
    const orderId = await placeOrder(`ec-type-${Date.now()}`);
    const body = JSON.stringify({
      id:   `evt_unsupported_${Date.now()}`,
      type: 'refund.issued',
      data: { order_id: orderId, amount: 200 },
    });
    const res = await sendWebhook(body);

    // Must be 200, not 500
    expect(res.status).toBe(200);
    expect(res.status).not.toBe(500);
    expect(res.body.received).toBe(true);

    // Order must remain PENDING — nothing was written
    const { rows } = await testDb.query(
      'SELECT payment_status FROM orders WHERE id = $1', [orderId]
    );
    expect(rows[0].payment_status).toBe('PENDING');
  });

  test('unsupported event type with missing data fields returns 400 or 200, never 500', async () => {
    // type is unknown AND data is missing — should hit the validation guard (400)
    const body = JSON.stringify({
      id:   `evt_nodatatype_${Date.now()}`,
      type: 'unknown.event',
      data: {},          // no order_id, no amount
    });
    const res = await sendWebhook(body);

    // 400 (validation guard) is acceptable; 500 is not
    expect([200, 400]).toContain(res.status);
    expect(res.status).not.toBe(500);
    // If it's an error response it must be in the standard envelope
    if (res.status !== 200) {
      expect(res.body).toHaveProperty('error');
      expect(res.body.error).toHaveProperty('code');
    }
  });

  // ── Case 4: second payment.succeeded (different event_id) on already-PAID order ──

  test('second payment.succeeded with a new event_id on an already-PAID order: returns 200, payment_status stays PAID, no second PAYMENT_RECEIVED event logged', async () => {
    const orderId = await placeOrder(`ec-double-pay-${Date.now()}`);

    // First payment: succeeds
    const firstEvtId = `evt_first_${Date.now()}`;
    const firstBody = webhookBody(orderId, 200, firstEvtId);
    const firstRes = await sendWebhook(firstBody);
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.duplicate).toBe(false);

    // Second payment: different event_id, same amount
    const secondEvtId = `evt_second_${Date.now() + 1}`;
    const secondBody = webhookBody(orderId, 200, secondEvtId);
    const secondRes = await sendWebhook(secondBody);

    // Must succeed cleanly — not 500
    expect(secondRes.status).toBe(200);
    expect(secondRes.status).not.toBe(500);
    expect(secondRes.body.received).toBe(true);

    // payment_status must still be PAID
    const { rows: orderRow } = await testDb.query(
      'SELECT payment_status FROM orders WHERE id = $1', [orderId]
    );
    expect(orderRow[0].payment_status).toBe('PAID');

    // Exactly ONE PAYMENT_RECEIVED event in the log (no double-write)
    const { rows: events } = await testDb.query(
      `SELECT COUNT(*) FROM order_events WHERE order_id = $1 AND event = 'PAYMENT_RECEIVED'`,
      [orderId]
    );
    expect(parseInt(events[0].count)).toBe(1);
  });

  // ── Case 5: re-serialized body (different spacing) is rejected ────────────

  test('signature computed over compact JSON is rejected when server receives pretty-printed JSON', async () => {
    const orderId = await placeOrder(`ec-spacing-${Date.now()}`);

    // Compact body — this is what we sign
    const compactBody = webhookBody(orderId, 200);

    // Pretty-printed body — same data, different bytes — this is what we send
    const prettyBody = JSON.stringify(JSON.parse(compactBody), null, 2);

    // Sign the compact body, send the pretty body
    const sigOnCompact = sign(compactBody);
    const res = await sendWebhook(prettyBody, sigOnCompact);

    // The raw bytes differ, so the HMAC won't match → 401
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
  });

});

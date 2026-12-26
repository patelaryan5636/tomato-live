'use strict';

const http = require('http');
const request = require('supertest');
const testDb = require('./helpers/testDb');
const testRedis = require('./helpers/testRedis');
const { getApp } = require('./helpers/testApp');
const { setLocation } = require('../src/modules/riders/location');

let app;
let server;
let redis;
let customerId;
let customerToken;
let otherCustomerToken;
let restaurantId;
let restaurantToken;
let riderId;
let riderToken;
const streams = new Set();

const PICKUP = { lat: 12.9716, lng: 77.5946 };
const DROP = { lat: 12.9916, lng: 77.5946 };

beforeAll(async () => {
  await testDb.setup();
  redis = await testRedis.connect();
  app = getApp();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  let actor = await registerActor('track-customer', 'customer');
  customerId = actor.id;
  customerToken = actor.token;
  actor = await registerActor('track-other-customer', 'customer');
  otherCustomerToken = actor.token;
  actor = await registerActor('track-restaurant', 'restaurant');
  restaurantId = actor.id;
  restaurantToken = actor.token;
  actor = await registerActor('track-rider', 'rider');
  riderId = actor.id;
  riderToken = actor.token;
}, 60000);

afterAll(async () => {
  try {
    for (const stream of streams) await stream.close();
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
      });
    }
    if (redis) await redis.del('riders:geo', 'riders:lastseen');
  } finally {
    try {
      await testRedis.disconnect();
    } finally {
      await testDb.teardown();
    }
  }
}, 60000);

async function registerActor(prefix, role) {
  const res = await request(app).post('/api/auth/register').send({
    email: `${prefix}@t.com`,
    password: 'password1',
    role,
    name: prefix,
    lat: PICKUP.lat,
    lng: PICKUP.lng,
    capacity: 2,
  });
  expect(res.status).toBe(201);
  return { id: res.body.user.id, token: res.body.token };
}

async function createAssignedOrder() {
  const { rows } = await testDb.query(
    `INSERT INTO orders
       (customer_id, restaurant_id, rider_id, status, payment_status,
        items, total, pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, $3, 'READY', 'PAID', '[]', 100, $4, $5, $6, $7)
     RETURNING id`,
    [customerId, restaurantId, riderId, PICKUP.lat, PICKUP.lng, DROP.lat, DROP.lng]
  );
  await testDb.query('UPDATE riders SET active_count = 1 WHERE id = $1', [riderId]);
  return rows[0].id;
}

function openTrackStream(orderId, token, queryToken = false) {
  return new Promise((resolve, reject) => {
    const path = `/api/orders/${orderId}/track` +
      (queryToken ? `?token=${encodeURIComponent(token)}` : '');
    const options = {
      hostname: '127.0.0.1',
      port: server.address().port,
      path,
      headers: {
        ...(queryToken ? {} : { Authorization: `Bearer ${token}` }),
        'Accept-Encoding': 'gzip',
      },
    };
    let responseStarted = false;
    const req = http.get(options, (res) => {
      responseStarted = true;
      if (res.statusCode !== 200) {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => reject(new Error(`SSE request failed: ${res.statusCode} ${body}`)));
        return;
      }

      const eventQueue = [];
      const waiters = [];
      let buffer = '';

      function dispatchEvent(frame) {
        if (!frame || frame.startsWith(':')) return;
        const lines = frame.replace(/\r/g, '').split('\n');
        const type = (lines.find((line) => line.startsWith('event:')) || 'event: message')
          .slice(6).trim();
        const data = lines.filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim()).join('\n');
        if (!data) return;
        const event = { type, data: JSON.parse(data) };
        const waiterIndex = waiters.findIndex((waiter) => waiter.type === type);
        if (waiterIndex === -1) {
          eventQueue.push(event);
        } else {
          const [waiter] = waiters.splice(waiterIndex, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(event);
        }
      }

      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          dispatchEvent(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
        }
      });

      const stream = {
        requestHeaders: options.headers,
        responseHeaders: res.headers,
        next(type, timeoutMs = 5000) {
          const eventIndex = eventQueue.findIndex((event) => event.type === type);
          if (eventIndex !== -1) return Promise.resolve(eventQueue.splice(eventIndex, 1)[0]);
          return new Promise((resolve, rejectNext) => {
            const waiter = {
              type,
              resolve,
              timer: setTimeout(() => {
                const index = waiters.indexOf(waiter);
                if (index !== -1) waiters.splice(index, 1);
                rejectNext(new Error(`Timed out waiting for SSE event "${type}"`));
              }, timeoutMs),
            };
            waiters.push(waiter);
          });
        },
        close() {
          return new Promise((done) => {
            if (res.destroyed) return done();
            const timer = setTimeout(done, 1000);
            res.once('close', () => {
              clearTimeout(timer);
              done();
            });
            req.destroy();
          });
        },
      };
      streams.add(stream);
      resolve(stream);
    });

    req.on('error', (err) => {
      if (!responseStarted) reject(err);
    });
  });
}

describe('GET /api/orders/:id/track (SSE)', () => {
  test('returns 400 for a malformed order UUID route parameter', async () => {
    const res = await request(app)
      .get('/api/orders/not-a-uuid/track')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('flushes SSE headers, then sends a snapshot and current-state ETA updates', async () => {
    const orderId = await createAssignedOrder();
    await setLocation(riderId, PICKUP.lat, PICKUP.lng - 0.02);
    const stream = await openTrackStream(orderId, customerToken);

    try {
      expect(stream.responseHeaders['content-type']).toMatch(/^text\/event-stream/);
      expect(stream.responseHeaders['cache-control']).toContain('no-cache');
      expect(stream.responseHeaders['x-accel-buffering']).toBe('no');
      expect(stream.responseHeaders['content-encoding']).toBeUndefined();

      const snapshot = await stream.next('snapshot');
      expect(snapshot.data).toMatchObject({
        order_id: orderId,
        status: 'READY',
        rider_id: riderId,
        pickup: PICKUP,
        drop: DROP,
      });
      expect(Number.isInteger(snapshot.data.surge_level)).toBe(true);

      const updated = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${riderToken}`)
        .send({ status: 'PICKED_UP' });
      expect(updated.status).toBe(200);

      const status = await stream.next('status');
      expect(status.data).toMatchObject({ order_id: orderId, status: 'PICKED_UP' });
      const eta = await stream.next('eta');
      expect(eta.data.eta.minutes).toBeLessThan(snapshot.data.eta.minutes);
    } finally {
      await stream.close();
      streams.delete(stream);
    }
  });

  test('accepts a query token and refuses another customer', async () => {
    const orderId = await createAssignedOrder();
    const denied = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${otherCustomerToken}`);
    expect(denied.status).toBe(403);

    const stream = await openTrackStream(orderId, customerToken, true);
    try {
      expect(stream.requestHeaders.authorization).toBeUndefined();
      const snapshot = await stream.next('snapshot');
      expect(snapshot.data.order_id).toBe(orderId);
    } finally {
      await stream.close();
      streams.delete(stream);
    }
  });

  test('updates rider location and ETA when the rider moves', async () => {
    const orderId = await createAssignedOrder();
    await setLocation(riderId, PICKUP.lat - 0.01, PICKUP.lng);
    const stream = await openTrackStream(orderId, customerToken);

    try {
      const snapshot = await stream.next('snapshot');
      expect(snapshot.data.eta).not.toBeNull();

      const locationResponse = await request(app)
        .post(`/api/riders/${riderId}/location`)
        .set('Authorization', `Bearer ${riderToken}`)
        .send(PICKUP);
      expect(locationResponse.status).toBe(204);

      const location = await stream.next('rider_location');
      const eta = await stream.next('eta');
      expect(location.data).toMatchObject({ order_id: orderId, rider_id: riderId, ...PICKUP });
      expect(eta.data.eta.minutes).toBeLessThan(snapshot.data.eta.minutes);
    } finally {
      await stream.close();
      streams.delete(stream);
    }
  });

  test('serves the local tracking demo page', async () => {
    const res = await request(app).get('/track.html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Tomato Live order tracking');
  });
});

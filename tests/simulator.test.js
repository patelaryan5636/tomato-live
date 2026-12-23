'use strict';

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

let server;
let baseUrl;
let orderStatus = 'PLACED';
let webhookResponse = { received: true };
let offerMode = false;
let offerAccepted = false;
const orderId = '00000000-0000-0000-0000-000000000101';
const riderId = '00000000-0000-0000-0000-000000000201';
const offerId = '00000000-0000-0000-0000-000000000301';

function respond(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'POST' && url.pathname === '/api/eval/actors') {
      respond(res, 200, {
        riders: [{ id: riderId, token: 'rider-token', capacity: 1 }],
        restaurants: [{ id: '00000000-0000-0000-0000-000000000202', token: 'restaurant-token' }],
        customers: [{ id: '00000000-0000-0000-0000-000000000203', token: 'customer-token' }],
      });
      return;
    }

    if (req.method === 'POST' && /\/api\/riders\/[^/]+\/location$/.test(url.pathname)) {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/orders') {
      respond(res, 201, { id: orderId, total: 250 });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/payments/webhook') {
      respond(res, 200, webhookResponse);
      return;
    }

    if (req.method === 'POST' && url.pathname === `/api/orders/${orderId}/status`) {
      orderStatus = JSON.parse(body).status;
      respond(res, 200, { id: orderId, status: orderStatus });
      return;
    }

    if (req.method === 'POST' && /\/api\/riders\/[^/]+\/offers\/[^/]+\/accept$/.test(url.pathname)) {
      offerAccepted = true;
      respond(res, 200, { id: orderId, status: 'READY', rider_id: riderId });
      return;
    }

    if (req.method === 'GET' && /\/api\/riders\/[^/]+\/offers$/.test(url.pathname)) {
      respond(res, 200, {
        offers: offerMode && orderStatus === 'READY' && !offerAccepted
          ? [{ offer_id: offerId, order_id: orderId }]
          : [],
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === `/api/orders/${orderId}`) {
      respond(res, 200, {
        id: orderId,
        status: orderStatus,
        rider_id: offerAccepted ? riderId : null,
      });
      return;
    }

    respond(res, 404, { error: { message: 'Not found' } });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function runSingleOrderSimulation() {
  const scriptPath = path.join(__dirname, '../scripts/simulate.js');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      scriptPath,
      '--base-url', baseUrl,
      '--riders', '1',
      '--orders', '1',
      '--minutes', '1',
      '--poll-interval-ms', '20',
      '--location-interval-ms', '20',
      '--drain-seconds', '1',
      '--request-timeout-ms', '1000',
      '--ignore-rate', '0',
    ], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, WEBHOOK_SECRET: 'test-webhook-secret' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('exits unsuccessfully when requested orders remain undelivered', async () => {
  orderStatus = 'PLACED';
  webhookResponse = { received: true };
  offerMode = false;
  offerAccepted = false;
  const result = await runSingleOrderSimulation();
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('Orders created: 1');
  expect(result.stdout).toContain('Delivered: 0');
  expect(result.stdout).toContain('Not delivered: 1');
  expect(result.stdout).toContain('payment webhook: 1 succeeded, 0 failed');
  expect(result.stdout).toMatch(/offers polled: \d+ succeeded, 0 failed/);
});

test('fails a silent 2xx webhook response and prints its first response body', async () => {
  orderStatus = 'PLACED';
  webhookResponse = { received: false, note: 'test-webhook-secret' };
  offerMode = false;
  offerAccepted = false;
  const result = await runSingleOrderSimulation();

  expect(result.code).toBe(1);
  expect(result.stdout).toContain('payment webhook: 0 succeeded, 1 failed');
  expect(result.stdout).toContain('restaurant accept: 0 succeeded, 0 failed');
  expect(result.stdout).toContain(
    'First failing response body (HTTP 200): {"received":false,"note":"[REDACTED]"}'
  );
});

test('reports the end-to-end offer and delivery phase timings', async () => {
  orderStatus = 'PLACED';
  webhookResponse = { received: true };
  offerMode = true;
  offerAccepted = false;
  const result = await runSingleOrderSimulation();

  expect(result.code).toBe(0);
  expect(result.stdout).toMatch(/READY to offer created \(first-poll observation proxy\): 1 samples;/);
  expect(result.stdout).toMatch(/Offer created to accepted \(first-poll observation proxy\): 1 samples;/);
  expect(result.stdout).toMatch(/Accepted to delivered: 1 samples;/);
});

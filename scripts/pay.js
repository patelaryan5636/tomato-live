#!/usr/bin/env node
'use strict';

/**
 * scripts/pay.js  —  Sign and send a test payment webhook.
 *
 * Usage:
 *   node scripts/pay.js <order_id> <amount>
 *
 * Examples:
 *   node scripts/pay.js abc123 300
 *   BASE_URL=https://tomato-live-api-3jfm.onrender.com node scripts/pay.js abc123 300
 *
 * Environment variables (read from .env automatically):
 *   WEBHOOK_SECRET  — signing secret (default: whsec_aiopen_r2_test)
 *   BASE_URL        — server base URL (default: http://localhost:3000)
 */

require('dotenv').config();
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const orderId = process.argv[2];
const amount  = parseFloat(process.argv[3]);

if (!orderId || isNaN(amount)) {
  console.error('Usage: node scripts/pay.js <order_id> <amount>');
  process.exit(1);
}

const secret  = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const baseUrl = process.env.BASE_URL       || 'http://localhost:3000';
const eventId = `evt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

const body = JSON.stringify({
  id:   eventId,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount },
});

const t = Math.floor(Date.now() / 1000);
const payload  = `${t}.${body}`;
const v1 = crypto.createHmac('sha256', secret).update(payload).digest('hex');
const signature = `t=${t},v1=${v1}`;

const url    = new URL('/api/payments/webhook', baseUrl);
const isHttps = url.protocol === 'https:';
const lib    = isHttps ? https : http;

const options = {
  hostname: url.hostname,
  port:     url.port || (isHttps ? 443 : 80),
  path:     url.pathname,
  method:   'POST',
  headers:  {
    'Content-Type':   'application/json',
    'Content-Length': Buffer.byteLength(body),
    'X-Signature':    signature,
  },
};

console.log(`Sending payment webhook to ${baseUrl}${url.pathname}`);
console.log(`  event_id  : ${eventId}`);
console.log(`  order_id  : ${orderId}`);
console.log(`  amount    : ${amount}`);
console.log(`  signature : ${signature}`);
console.log('');

const req = lib.request(options, (res) => {
  let data = '';
  res.on('data', (chunk) => { data += chunk; });
  res.on('end', () => {
    console.log(`HTTP ${res.statusCode}`);
    try {
      console.log(JSON.stringify(JSON.parse(data), null, 2));
    } catch {
      console.log(data);
    }
    process.exit(res.statusCode === 200 ? 0 : 1);
  });
});

req.on('error', (err) => {
  console.error('Request failed:', err.message);
  process.exit(1);
});

req.write(body);
req.end();

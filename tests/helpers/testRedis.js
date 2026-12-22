'use strict';

/**
 * Test Redis client helper.
 *
 * The shared src/redis/index.js uses maxRetriesPerRequest:null (required by
 * BullMQ).  That setting causes ioredis to retry forever and hang Jest on
 * teardown.  This module provides a lightweight test-only client that:
 *   - has a small finite retry count so it fails fast on bad URLs
 *   - exposes quit() so afterAll can close the connection cleanly
 *
 * Usage:
 *   const testRedis = require('./helpers/testRedis');
 *   beforeAll(() => testRedis.connect());
 *   afterAll(() => testRedis.disconnect());
 *   // use testRedis.client for direct Redis commands in tests
 */

require('dotenv').config();
const Redis = require('ioredis');

let client = null;

async function connect() {
  client = new Redis(process.env.REDIS_URL, {
    maxRetriesPerRequest: 3,
    connectTimeout:       8000,
    lazyConnect:          true,
    enableReadyCheck:     false,
  });
  await client.connect();
  return client;
}

async function disconnect() {
  if (client) {
    await client.quit();
    client = null;
  }
}

function getClient() {
  if (!client) throw new Error('testRedis not connected — call connect() first');
  return client;
}

module.exports = { connect, disconnect, getClient };

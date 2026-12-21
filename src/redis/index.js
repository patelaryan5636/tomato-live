'use strict';

const Redis = require('ioredis');
const env = require('../config/env');

// Single shared client – reused by BullMQ and all modules.
// ioredis auto-reconnects on disconnect.
const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null, // required by BullMQ
  enableReadyCheck: true,
  lazyConnect: false,
});

redis.on('connect', () => console.log('Redis connected'));
redis.on('error', (err) => console.error('Redis error:', err.message));

module.exports = redis;

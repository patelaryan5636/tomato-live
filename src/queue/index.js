'use strict';

/**
 * BullMQ queue connections.
 *
 * In test environment (NODE_ENV=test) the BullMQ worker is never started,
 * so we export no-op stubs to prevent ioredis from opening persistent
 * connections that hang Jest on teardown.
 */

const env = require('../config/env');

// ── Test stubs ────────────────────────────────────────────────────────────────
if (process.env.NODE_ENV === 'test') {
  module.exports = {
    dispatchQueue:   null,
    queueConn:       null,
    enqueueDispatch: async () => {},
    scheduleExpiry:  async () => {},
  };
} else {
  // ── Production / development ───────────────────────────────────────────────
  const { Queue } = require('bullmq');
  const Redis = require('ioredis');

  function makeConn() {
    return new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck:     false,
      lazyConnect:          false,
    });
  }

  const queueConn = makeConn();

  const dispatchQueue = new Queue('dispatch', {
    connection: queueConn,
    defaultJobOptions: {
      removeOnComplete: 100,
      removeOnFail:     200,
      attempts:         1,
    },
  });

  async function enqueueDispatch(orderId, attemptRound = 0) {
    await dispatchQueue.add(
      'offer-order',
      { orderId, attemptRound },
      { jobId: `dispatch:${orderId}:r${attemptRound}:${Date.now()}` }
    );
  }

  async function scheduleExpiry(orderId, offerId, attemptRound) {
    await dispatchQueue.add(
      'expire-offer',
      { orderId, offerId, attemptRound },
      { delay: 30_000, jobId: `expire:${offerId}` }
    );
  }

  module.exports = { dispatchQueue, queueConn, enqueueDispatch, scheduleExpiry };
}

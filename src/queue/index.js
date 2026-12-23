'use strict';

/**
 * BullMQ queue connections.
 *
 * In test environment (NODE_ENV=test) the BullMQ worker is never started,
 * so we export no-op stubs to prevent ioredis from opening persistent
 * connections that hang Jest on teardown.
 */

const env = require('../config/env');
const DISPATCH_QUEUE_NAME = 'dispatch';
const DISPATCH_QUEUE_PREFIX = 'bull';
const DISPATCH_ROUNDS_KEY = 'dispatch:rounds';

// ── Test stubs ────────────────────────────────────────────────────────────────
if (process.env.NODE_ENV === 'test') {
  module.exports = {
    dispatchQueue: {
      getJobCounts: async (...types) => Object.fromEntries(types.map((type) => [type, 0])),
      pause: async () => {},
      resume: async () => {},
      obliterate: async () => {},
    },
    queueConn:       null,
    createQueueConnection: () => null,
    enqueueDispatch: async () => {},
    scheduleExpiry:  async () => {},
    DISPATCH_QUEUE_NAME,
    DISPATCH_QUEUE_PREFIX,
    DISPATCH_ROUNDS_KEY,
  };
} else {
  // ── Production / development ───────────────────────────────────────────────
  const { Queue } = require('bullmq');
  const Redis = require('ioredis');

  function createQueueConnection() {
    return new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck:     false,
      lazyConnect:          false,
    });
  }

  const queueConn = createQueueConnection();
  queueConn.on('error', (err) => {
    console.error('Dispatch queue Redis connection error:', err.message);
  });

  const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
    connection: queueConn,
    prefix: DISPATCH_QUEUE_PREFIX,
    defaultJobOptions: {
      removeOnComplete: 100,
      removeOnFail:     100,
      attempts:         1,
    },
  });

  async function enqueueDispatch(orderId, attemptRound = 0) {
    const jobId = `dispatch-${orderId}-r${attemptRound}`;
    const existing = await dispatchQueue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.remove();
      } else {
        return existing;
      }
    }

    await queueConn.hset(DISPATCH_ROUNDS_KEY, orderId, attemptRound);
    return dispatchQueue.add(
      'offer-order',
      { orderId, attemptRound },
      {
        jobId,
        removeOnComplete: 100,
        removeOnFail: 100,
      }
    );
  }

  async function scheduleExpiry(orderId, offerId, attemptRound) {
    await dispatchQueue.add(
      'expire-offer',
      { orderId, offerId, attemptRound },
      { delay: 30_000, jobId: `expire-${offerId}` }
    );
  }

  module.exports = {
    dispatchQueue,
    queueConn,
    createQueueConnection,
    enqueueDispatch,
    scheduleExpiry,
    DISPATCH_QUEUE_NAME,
    DISPATCH_QUEUE_PREFIX,
    DISPATCH_ROUNDS_KEY,
  };
}

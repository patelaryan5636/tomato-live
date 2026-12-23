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
const DISPATCH_QUEUED_KEY = 'dispatch:queued';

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
    enqueueDispatchBatch: async () => [],
    releaseDispatchJob: async () => {},
    rebuildDispatchQueuedIndex: async () => {},
    scheduleExpiry:  async () => {},
    DISPATCH_QUEUE_NAME,
    DISPATCH_QUEUE_PREFIX,
    DISPATCH_ROUNDS_KEY,
    DISPATCH_QUEUED_KEY,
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

  async function enqueueDispatchBatch(entries) {
    const uniqueEntries = [...new Map(
      entries.map((entry) => [
        `${entry.orderId}:${entry.attemptRound}`,
        entry,
      ])
    ).values()];
    if (uniqueEntries.length === 0) return [];

    const resolved = await Promise.all(uniqueEntries.map(async ({ orderId, attemptRound }) => {
      const jobId = `dispatch-${orderId}-r${attemptRound}`;
      const existing = await dispatchQueue.getJob(jobId);
      if (!existing) return { orderId, attemptRound, jobId, add: true };

      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.remove();
        return { orderId, attemptRound, jobId, add: true };
      }
      return { orderId, attemptRound, jobId, job: existing, add: false };
    }));

    const markedIds = resolved.map((entry) => entry.jobId);
    if (markedIds.length) await queueConn.sadd(DISPATCH_QUEUED_KEY, ...markedIds);
    const newEntries = resolved.filter((entry) => entry.add);
    if (newEntries.length === 0) return resolved.map((entry) => entry.job);

    const roundFields = newEntries.flatMap(
      ({ orderId, attemptRound }) => [orderId, attemptRound]
    );
    if (roundFields.length) await queueConn.hset(DISPATCH_ROUNDS_KEY, ...roundFields);
    try {
      const jobs = await dispatchQueue.addBulk(newEntries.map((entry) => ({
        name: 'offer-order',
        data: { orderId: entry.orderId, attemptRound: entry.attemptRound },
        opts: {
          jobId: entry.jobId,
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      })));
      let nextJob = 0;
      return resolved.map((entry) => entry.add ? jobs[nextJob++] : entry.job);
    } catch (error) {
      await queueConn.srem(DISPATCH_QUEUED_KEY, ...newEntries.map((entry) => entry.jobId));
      throw error;
    }
  }

  async function enqueueDispatch(orderId, attemptRound = 0) {
    const [job] = await enqueueDispatchBatch([{ orderId, attemptRound }]);
    return job;
  }

  async function releaseDispatchJob(jobId) {
    await queueConn.srem(DISPATCH_QUEUED_KEY, jobId);
  }

  async function rebuildDispatchQueuedIndex() {
    const jobs = await dispatchQueue.getJobs(
      ['waiting', 'active', 'paused'],
      0,
      -1
    );
    const jobIds = jobs
      .filter((job) => job.name === 'offer-order')
      .map((job) => job.id);
    await queueConn.del(DISPATCH_QUEUED_KEY);
    if (jobIds.length) await queueConn.sadd(DISPATCH_QUEUED_KEY, ...jobIds);
    return jobIds.length;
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
    enqueueDispatchBatch,
    releaseDispatchJob,
    rebuildDispatchQueuedIndex,
    scheduleExpiry,
    DISPATCH_QUEUE_NAME,
    DISPATCH_QUEUE_PREFIX,
    DISPATCH_ROUNDS_KEY,
    DISPATCH_QUEUED_KEY,
  };
}

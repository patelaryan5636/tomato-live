'use strict';

/**
 * BullMQ dispatch worker.
 *
 * Processes two job types:
 *   offer-order  — try to create an offer for an order
 *   expire-offer — expire a pending offer and re-dispatch
 *
 * Started in server.js AFTER migrations complete.
 */

const { Worker } = require('bullmq');
const { performance } = require('perf_hooks');
const runtimeMetrics = require('../../metrics/runtime');
const { removeCachedRiderOffer } = require('../riders/offerCache');
const { triggerDispatch } = require('./scheduler');
const {
  tryCreateOffer,
  addToDispatchSet,
  advanceDispatchRound,
  removeFromDispatchSet,
} = require('./service');
const {
  createQueueConnection,
  releaseDispatchJob,
  DISPATCH_QUEUE_NAME,
  DISPATCH_QUEUE_PREFIX,
} = require('../../queue/index');
const db = require('../../db/index');

const WORKER_CONCURRENCY = 10;
let workerInstance = null;
let workerReady = false;

async function processJob(job) {
  const started = performance.now();
  try {
    return await processJobWork(job);
  } finally {
    runtimeMetrics.record(
      'dispatch_job_duration_ms',
      performance.now() - started
    );
  }
}

async function processJobWork(job) {
  const { name, data } = job;
  const orderId = data?.orderId;

  if (name === 'offer-order') {
    const { orderId, attemptRound = 0 } = data;
    console.log(`Dispatch job received for order ${orderId}`);

    const result = await tryCreateOffer(orderId, attemptRound);

    if (result.offered) {
      console.log(`Dispatch offer created for order ${orderId}`);
      return { scheduleMore: true };
    }

    switch (result.reason) {
      case 'NOT_READY':
      case 'NOT_FOUND':
        await removeFromDispatchSet(orderId);
        return { scheduleMore: true };

      case 'NO_RIDER':
        console.log(`No riders found for order ${orderId}`);
        return { scheduleMore: false };

      case 'ALL_TRIED':
        await advanceDispatchRound(orderId, attemptRound);
        return { scheduleMore: false };

      case 'WAITING_FOR_OLDER_ORDER':
        return { scheduleMore: false };

      case 'OFFER_EXISTS':
        await removeFromDispatchSet(orderId);
        return { scheduleMore: true };

      default:
        await removeFromDispatchSet(orderId);
        return { scheduleMore: true };
    }
  }

  if (name === 'expire-offer') {
    const { orderId, offerId, attemptRound = 0 } = data;

    // Expire offer only if still PENDING
    const result = await db.query(
      `UPDATE offers SET status = 'EXPIRED'
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id, rider_id`,
      [offerId]
    );

    if (result.rowCount > 0) {
      await removeCachedRiderOffer(result.rows[0].rider_id, offerId, orderId);
      await addToDispatchSet(orderId, attemptRound);
      return { scheduleMore: true };
    } else {
      await removeFromDispatchSet(orderId);
      return { scheduleMore: false };
    }
  }

  return { scheduleMore: false };
}

function startWorker() {
  const conn = createQueueConnection();

  workerInstance = new Worker(DISPATCH_QUEUE_NAME, processJob, {
    connection:  conn,
    prefix: DISPATCH_QUEUE_PREFIX,
    concurrency: WORKER_CONCURRENCY,
  });

  workerInstance.on('ready', () => {
    workerReady = true;
    console.log('Dispatch worker started');
  });

  workerInstance.on('failed', (job, err) => {
    console.error(
      `Dispatch worker job failed [${job?.name}, ${job?.id}]:`,
      err.message
    );
    if (job?.name === 'offer-order') {
      releaseDispatchJob(job.id).catch((releaseError) => {
        console.error('Dispatch job slot release failed:', releaseError.message);
      });
    }
  });

  workerInstance.on('completed', (job, result) => {
    const release = job?.name === 'offer-order'
      ? releaseDispatchJob(job.id)
      : Promise.resolve();
    release
      .then(() => {
        if (result?.scheduleMore) triggerDispatch('job completion');
      })
      .catch((err) => {
        console.error('Dispatch job completion handling failed:', err.message);
      });
  });

  workerInstance.on('error', (err) => {
    workerReady = false;
    console.error('Dispatch worker connection error:', err.message);
  });

  return workerInstance;
}

function isWorkerReady() {
  return workerReady;
}

async function stopWorker() {
  if (workerInstance) {
    await workerInstance.close();
    workerInstance = null;
    workerReady = false;
  }
}

async function pauseWorker() {
  if (workerInstance) await workerInstance.pause();
}

async function resumeWorker() {
  if (workerInstance) await workerInstance.resume();
}

module.exports = {
  startWorker,
  stopWorker,
  isWorkerReady,
  pauseWorker,
  resumeWorker,
  processJob,
  WORKER_CONCURRENCY,
};

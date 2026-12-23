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
const {
  tryCreateOffer,
  addToDispatchSet,
  advanceDispatchRound,
  removeFromDispatchSet,
} = require('./service');
const {
  createQueueConnection,
  DISPATCH_QUEUE_NAME,
  DISPATCH_QUEUE_PREFIX,
} = require('../../queue/index');
const db = require('../../db/index');

let workerInstance = null;
let workerReady = false;

async function processJob(job) {
  const { name, data } = job;
  const orderId = data?.orderId;
  if (orderId) console.log(`Dispatch job received for order ${orderId}`);

  if (name === 'offer-order') {
    const { orderId, attemptRound = 0 } = data;

    const result = await tryCreateOffer(orderId, attemptRound);

    if (result.offered) {
      // Offer created — expiry job already scheduled inside tryCreateOffer
      console.log(`Offer created for order ${orderId}; rider ${result.riderId}`);
      // The order leaves dispatch:pending until its expiry job needs to retry.
      return;
    }

    console.log(`Dispatch job for order ${orderId} did not create an offer: ${result.reason}`);
    switch (result.reason) {
      case 'NOT_READY':
      case 'NOT_FOUND':
        // Order is gone or no longer needs dispatch
        await removeFromDispatchSet(orderId);
        return;

      case 'NO_RIDER':
        console.log(`No riders found for order ${orderId}; leaving it pending for the sweeper`);
        return;

      case 'ALL_TRIED':
        console.log(`Dispatch: all riders tried for ${orderId}; advancing its round`);
        await advanceDispatchRound(orderId, attemptRound);
        return;

      case 'WAITING_FOR_OLDER_ORDER':
        // The bounded sweeper will enqueue it again after older work advances.
        return;

      case 'OFFER_EXISTS':
        // Another worker already created the live offer for this order.
        await removeFromDispatchSet(orderId);
        return;

      default:
        await removeFromDispatchSet(orderId);
    }
  }

  if (name === 'expire-offer') {
    const { orderId, offerId, attemptRound = 0 } = data;

    // Expire offer only if still PENDING
    const result = await db.query(
      `UPDATE offers SET status = 'EXPIRED'
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id`,
      [offerId]
    );

    if (result.rowCount > 0) {
      console.log(`Dispatch: offer ${offerId} expired for order ${orderId}`);
      // The bounded sweeper will enqueue the pending order.
      await addToDispatchSet(orderId, attemptRound);
    } else {
      // Offer was already accepted or expired elsewhere — nothing to do
      await removeFromDispatchSet(orderId);
    }
  }
}

function startWorker() {
  const conn = createQueueConnection();

  workerInstance = new Worker(DISPATCH_QUEUE_NAME, processJob, {
    connection:  conn,
    prefix: DISPATCH_QUEUE_PREFIX,
    concurrency: 10,  // process up to 10 jobs concurrently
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
};

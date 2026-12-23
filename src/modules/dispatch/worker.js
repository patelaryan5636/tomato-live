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
const Redis = require('ioredis');
const env = require('../../config/env');
const {
  tryCreateOffer,
  addToDispatchSet,
  removeFromDispatchSet,
} = require('./service');
const { enqueueDispatch } = require('../../queue/index');
const db = require('../../db/index');

const RETRY_DELAY_MS = parseInt(process.env.DISPATCH_RETRY_MS, 10) || 3_000;

function makeWorkerConn() {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck:     false,
    lazyConnect:          false,
  });
}

let workerInstance = null;

async function processJob(job) {
  const { name, data } = job;

  if (name === 'offer-order') {
    const { orderId, attemptRound = 0 } = data;

    const result = await tryCreateOffer(orderId, attemptRound);

    if (result.offered) {
      // Offer created — expiry job already scheduled inside tryCreateOffer
      console.log(`Dispatch: offered order ${orderId} to rider ${result.riderId}`);
      // The order leaves dispatch:pending until its expiry job needs to retry.
      return;
    }

    switch (result.reason) {
      case 'NOT_READY':
      case 'NOT_FOUND':
        // Order is gone or no longer needs dispatch
        await removeFromDispatchSet(orderId);
        return;

      case 'NO_RIDER':
        // Nobody nearby — retry in a fresh round after a short cooldown.
        console.log(`Dispatch: no rider found for ${orderId}, retrying in ${RETRY_DELAY_MS}ms`);
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        await enqueueDispatch(orderId, attemptRound + 1);
        return;

      case 'ALL_TRIED':
        // All candidates were tried — cool down before starting another round.
        console.log(`Dispatch: all riders tried for ${orderId}, starting new round`);
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        await enqueueDispatch(orderId, attemptRound + 1);
        return;

      case 'WAITING_FOR_OLDER_ORDER':
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        await enqueueDispatch(orderId, attemptRound + 1);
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
      // Order still unassigned — dispatch to next rider
      await addToDispatchSet(orderId);
      await enqueueDispatch(orderId, attemptRound);
    } else {
      // Offer was already accepted or expired elsewhere — nothing to do
      await removeFromDispatchSet(orderId);
    }
  }
}

function startWorker() {
  const conn = makeWorkerConn();

  workerInstance = new Worker('dispatch', processJob, {
    connection:  conn,
    concurrency: 10,  // process up to 10 jobs concurrently
  });

  workerInstance.on('completed', (job) => {
    if (process.env.NODE_ENV !== 'test') {
      // Suppress noisy logs in test
    }
  });

  workerInstance.on('failed', (job, err) => {
    console.error(`Dispatch worker job failed [${job?.name}]:`, err.message);
  });

  console.log('Dispatch worker started');
  return workerInstance;
}

async function stopWorker() {
  if (workerInstance) {
    await workerInstance.close();
    workerInstance = null;
  }
}

module.exports = { startWorker, stopWorker };

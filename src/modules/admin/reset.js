'use strict';

const db = require('../../db/index');
const env = require('../../config/env');
const redis = require('../../redis');
const { dispatchQueue } = require('../../queue');
const { pauseWorker, resumeWorker } = require('../dispatch/worker');
const { createError } = require('../../middleware/errorHandler');
const { riderOffersKey, OFFER_CACHE_INDEX_KEY } = require('../riders/offerCache');

const REDIS_KEYS_TO_CLEAR = [
  'riders:geo',
  'riders:lastseen',
  'dispatch:pending',
  'dispatch:rounds',
  'dispatch:queued',
];
const ACTIVE_JOB_DRAIN_TIMEOUT_MS = 30_000;
const ACTIVE_JOB_POLL_INTERVAL_MS = 100;

async function waitForActiveJobsToFinish() {
  const deadline = Date.now() + ACTIVE_JOB_DRAIN_TIMEOUT_MS;
  while (true) {
    const counts = await dispatchQueue.getJobCounts('active');
    if (counts.active === 0) return;
    if (Date.now() >= deadline) {
      throw createError(409, 'DISPATCH_BUSY', 'Dispatch jobs did not finish in time');
    }
    await new Promise((resolve) => setTimeout(resolve, ACTIVE_JOB_POLL_INTERVAL_MS));
  }
}

async function clearEvalDatabase() {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM offers');
    await client.query('DELETE FROM order_events');
    await client.query('DELETE FROM idempotency_keys');
    await client.query('DELETE FROM webhook_events');
    await client.query('DELETE FROM orders');
    await client.query('DELETE FROM riders');
    await client.query("DELETE FROM users WHERE role <> 'admin'");
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Eval reset rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function resetEvalData() {
  if (!env.ENABLE_EVAL) {
    throw createError(403, 'EVAL_DISABLED', 'Eval reset is disabled');
  }

  let queuePaused = false;
  let workerPaused = false;
  let operationError = null;
  try {
    await dispatchQueue.pause();
    queuePaused = true;
    await pauseWorker();
    workerPaused = true;
    await waitForActiveJobsToFinish();

    await clearEvalDatabase();
    await dispatchQueue.obliterate();
    const cachedRiderIds = await redis.smembers(OFFER_CACHE_INDEX_KEY);
    await redis.del(
      ...REDIS_KEYS_TO_CLEAR,
      OFFER_CACHE_INDEX_KEY,
      ...cachedRiderIds.map(riderOffersKey)
    );
    return { reset: true };
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    let cleanupError = null;
    if (queuePaused) {
      try {
        await dispatchQueue.resume();
      } catch (error) {
        cleanupError = error;
        if (operationError) {
          console.error('Dispatch queue resume failed after eval reset error:', error.message);
        }
      }
    }
    if (workerPaused) {
      try {
        await resumeWorker();
      } catch (error) {
        if (!cleanupError) cleanupError = error;
        if (operationError) {
          console.error('Dispatch worker resume failed after eval reset error:', error.message);
        }
      }
    }
    if (!operationError && cleanupError) {
      throw cleanupError;
    }
  }
}

module.exports = { resetEvalData };

'use strict';

/**
 * Feeds a bounded number of oldest pending orders to the dispatch queue.
 */

const db = require('../../db/index');
const redis = require('../../redis/index');
const { enqueueDispatch, DISPATCH_ROUNDS_KEY } = require('../../queue/index');
const { LASTSEEN_KEY } = require('../riders/location');
const { PENDING_DISPATCH_KEY } = require('./service');

const SWEEPER_INTERVAL_MS = parseInt(process.env.DISPATCH_SWEEPER_MS, 10) || 5_000;
const RIDER_FRESHNESS_SECONDS = 60;
const JOBS_PER_FRESH_RIDER = 2;

let sweeperTimer = null;
let sweepInProgress = false;

async function sweepDispatchPending() {
  if (sweepInProgress) return 0;
  sweepInProgress = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const freshRiderCount = await redis.zcount(
      LASTSEEN_KEY,
      now - RIDER_FRESHNESS_SECONDS,
      '+inf'
    );
    if (freshRiderCount === 0) return 0;

    const pendingIds = await redis.smembers(PENDING_DISPATCH_KEY);
    if (pendingIds.length === 0) return 0;

    const limit = freshRiderCount * JOBS_PER_FRESH_RIDER;
    const { rows } = await db.query(
      `SELECT o.id
       FROM orders o
       WHERE o.id = ANY($1::uuid[])
         AND o.status = 'READY'
         AND o.rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM offers f
           WHERE f.order_id = o.id
             AND f.status = 'PENDING'
             AND f.expires_at > now()
         )
       ORDER BY o.created_at ASC, o.id ASC
       LIMIT $2`,
      [pendingIds, limit]
    );
    if (rows.length === 0) return 0;

    const rounds = await redis.hmget(
      DISPATCH_ROUNDS_KEY,
      ...rows.map((row) => row.id)
    );
    for (let index = 0; index < rows.length; index += 1) {
      await enqueueDispatch(rows[index].id, Number(rounds[index]) || 0);
    }

    console.log(
      `Dispatch sweeper enqueued ${rows.length} of ${pendingIds.length} pending order(s) ` +
      `for ${freshRiderCount} fresh rider(s)`
    );
    return rows.length;
  } finally {
    sweepInProgress = false;
  }
}

function startDispatchSweeper() {
  sweeperTimer = setInterval(async () => {
    try {
      await sweepDispatchPending();
    } catch (err) {
      console.error('Dispatch sweeper error:', err.message);
    }
  }, SWEEPER_INTERVAL_MS);

  sweeperTimer.unref();
  return sweeperTimer;
}

function stopDispatchSweeper() {
  if (sweeperTimer) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }
}

module.exports = { startDispatchSweeper, stopDispatchSweeper, sweepDispatchPending };

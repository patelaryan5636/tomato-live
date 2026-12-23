'use strict';

/**
 * Dispatch safety-net sweeper.
 *
 * Every 5 s, reads dispatch:pending from Redis and re-enqueues any order
 * that has been waiting too long without getting an offer.
 *
 * IMPORTANT: This function does NOT query Postgres.
 * The set is rebuilt from Postgres once at startup; after that it is
 * maintained purely in Redis (addToDispatchSet / removeFromDispatchSet).
 */

const redis = require('../../redis/index');
const { enqueueDispatch } = require('../../queue/index');
const { PENDING_DISPATCH_KEY } = require('./service');
const { DISPATCH_ROUNDS_KEY } = require('../../queue/index');

const SWEEPER_INTERVAL_MS = parseInt(process.env.DISPATCH_SWEEPER_MS, 10) || 5_000;

let sweeperTimer = null;

async function sweepDispatchPending() {
  const members = await redis.smembers(PENDING_DISPATCH_KEY);
  if (members.length === 0) return; // nothing to do — Neon stays asleep

  const rounds = await redis.hmget(DISPATCH_ROUNDS_KEY, ...members);
  for (let index = 0; index < members.length; index += 1) {
    await enqueueDispatch(members[index], Number(rounds[index]) || 0);
  }
  console.log(`Dispatch sweeper checked ${members.length} pending order(s)`);
}

function startDispatchSweeper() {
  sweeperTimer = setInterval(async () => {
    try {
      await sweepDispatchPending();
    } catch (err) {
      console.error('Dispatch sweeper error:', err.message);
    }
  }, SWEEPER_INTERVAL_MS);

  sweeperTimer.unref(); // don't block process exit
  return sweeperTimer;
}

function stopDispatchSweeper() {
  if (sweeperTimer) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }
}

module.exports = { startDispatchSweeper, stopDispatchSweeper, sweepDispatchPending };

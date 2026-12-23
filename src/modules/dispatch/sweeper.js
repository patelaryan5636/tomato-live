'use strict';

/**
 * Periodic safety net for the event-driven dispatch scheduler.
 */

const { schedulePendingDispatch } = require('./scheduler');

const SWEEPER_INTERVAL_MS = parseInt(process.env.DISPATCH_SWEEPER_MS, 10) || 5_000;

let sweeperTimer = null;

async function sweepDispatchPending() {
  return schedulePendingDispatch();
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

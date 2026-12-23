'use strict';

const { randomUUID } = require('crypto');
const db = require('../../db/index');
const redis = require('../../redis/index');
const {
  enqueueDispatchBatch,
  rebuildDispatchQueuedIndex,
  DISPATCH_QUEUED_KEY,
  DISPATCH_ROUNDS_KEY,
} = require('../../queue/index');

const PENDING_DISPATCH_KEY = 'dispatch:pending';
const RIDER_LAST_SEEN_KEY = 'riders:lastseen';
const SCHEDULER_LOCK_KEY = 'dispatch:scheduler:lock';
const SCHEDULER_LOCK_TTL_MS = 30_000;
const JOBS_PER_FRESH_RIDER = 2;

const RELEASE_LOCK_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

async function schedulePendingDispatch() {
  const token = randomUUID();
  const lock = await redis.set(
    SCHEDULER_LOCK_KEY,
    token,
    'PX',
    SCHEDULER_LOCK_TTL_MS,
    'NX'
  );
  if (lock !== 'OK') return 0;

  try {
    const now = Math.floor(Date.now() / 1000);
    const freshRiders = await redis.zcount(
      RIDER_LAST_SEEN_KEY,
      now - 60,
      '+inf'
    );
    if (freshRiders === 0) return 0;

    await rebuildDispatchQueuedIndex();
    const scheduledCount = await redis.scard(DISPATCH_QUEUED_KEY);
    const availableSlots = freshRiders * JOBS_PER_FRESH_RIDER - scheduledCount;
    if (availableSlots <= 0) return 0;

    const pendingIds = await redis.smembers(PENDING_DISPATCH_KEY);
    if (pendingIds.length === 0) return 0;

    const rounds = await redis.hmget(DISPATCH_ROUNDS_KEY, ...pendingIds);
    const scheduledIds = new Set(await redis.smembers(DISPATCH_QUEUED_KEY));
    const candidates = pendingIds.filter((orderId, index) => {
      const round = Number(rounds[index]) || 0;
      return !scheduledIds.has(`dispatch-${orderId}-r${round}`);
    });
    if (candidates.length === 0) return 0;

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
      [candidates, availableSlots]
    );
    if (rows.length === 0) return 0;

    const candidateRounds = await redis.hmget(
      DISPATCH_ROUNDS_KEY,
      ...rows.map((row) => row.id)
    );
    await enqueueDispatchBatch(rows.map((row, index) => ({
      orderId: row.id,
      attemptRound: Number(candidateRounds[index]) || 0,
    })));
    return rows.length;
  } finally {
    await redis.eval(RELEASE_LOCK_SCRIPT, 1, SCHEDULER_LOCK_KEY, token);
  }
}

function triggerDispatch(reason) {
  if (process.env.NODE_ENV === 'test') return;
  schedulePendingDispatch().catch((error) => {
    console.error(`Dispatch scheduler failed after ${reason}:`, error.message);
  });
}

module.exports = { schedulePendingDispatch, triggerDispatch };

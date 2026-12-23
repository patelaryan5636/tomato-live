'use strict';

const express = require('express');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { getDelayReport } = require('./service');
const { getSurgeState } = require('../dispatch/bonus');
const redis = require('../../redis');
const { LASTSEEN_KEY } = require('../riders/location');
const { PENDING_DISPATCH_KEY } = require('../dispatch/service');
const { isWorkerReady } = require('../dispatch/worker');
const { dispatchQueue } = require('../../queue');

const router = express.Router();
const QUEUE_COUNT_TYPES = ['waiting', 'active', 'delayed', 'failed'];

async function supportsCommand(operation) {
  try {
    await operation();
    return true;
  } catch (error) {
    if (/unknown command|unknown subcommand|NOPERM/i.test(error.message)) {
      return false;
    }
    throw error;
  }
}

router.get('/delays', authenticate, requireRole('admin'), async (_req, res, next) => {
  try {
    res.json(await getDelayReport());
  } catch (err) {
    next(err);
  }
});

router.get('/bonus-status', authenticate, requireRole('admin'), async (_req, res, next) => {
  try {
    const surge = await getSurgeState();
    res.json({
      features: {
        rate_limiting: true,
        surge_aware_assignment: true,
        batching: true,
      },
      surge_level: surge.level,
      surge,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/dispatch-debug', authenticate, requireRole('admin'), async (_req, res, next) => {
  try {
    const now = Math.floor(Date.now() / 1000);
    const [queueCounts, onlineRiders, dispatchPending, redisInfo, geoSearch, lua] =
      await Promise.all([
        dispatchQueue.getJobCounts(...QUEUE_COUNT_TYPES),
        redis.zcount(LASTSEEN_KEY, now - 60, '+inf'),
        redis.scard(PENDING_DISPATCH_KEY),
        redis.info('server'),
        supportsCommand(() => redis.call(
          'GEOSEARCH',
          'dispatch:debug-probe',
          'FROMLONLAT', 0, 0,
          'BYRADIUS', 1, 'km',
          'COUNT', 1
        )),
        supportsCommand(() => redis.eval('return 1', 0)),
      ]);
    const version = redisInfo.match(
      /(?:^|\r?\n)(?:redis_version|valkey_version):([^\r\n]+)/i
    );

    res.json({
      worker_ready: isWorkerReady(),
      queue_counts: Object.fromEntries(
        QUEUE_COUNT_TYPES.map((type) => [type, queueCounts[type]])
      ),
      online_riders: onlineRiders,
      dispatch_pending: dispatchPending,
      redis: {
        version: version ? version[1] : null,
        geosearch_supported: geoSearch,
        lua_supported: lua,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

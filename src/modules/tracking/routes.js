'use strict';

const express = require('express');
const { authenticate } = require('../../middleware/authenticate');
const { createError } = require('../../middleware/errorHandler');
const validateUuidParam = require('../../middleware/validateUuidParam');
const { getOrder } = require('../orders/service');
const { getRiderPosition } = require('../riders/location');
const {
  orderChannel,
  riderChannel,
  subscribeChannel,
} = require('./pubsub');
const { calculateEta } = require('./eta');
const { getSurgeState } = require('../dispatch/bonus');

const HEARTBEAT_INTERVAL_MS = 15_000;
const router = express.Router();

router.param('id', validateUuidParam);
router.use(authenticate);

function mayTrackOrder(user, order) {
  return user.role === 'admin' ||
    user.id === order.customer_id ||
    user.id === order.restaurant_id ||
    (user.role === 'rider' && user.id === order.rider_id);
}

function writeEvent(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}

function routePoints(order) {
  return {
    pickup: order.pickup_lat == null || order.pickup_lng == null
      ? null
      : { lat: Number(order.pickup_lat), lng: Number(order.pickup_lng) },
    drop: { lat: Number(order.drop_lat), lng: Number(order.drop_lng) },
  };
}

router.get('/:id/track', async (req, res, next) => {
  let closed = false;
  let snapshotSent = false;
  let heartbeat = null;
  let cleanupPromise = null;
  let currentOrder;
  let currentRiderChannel = null;
  let unsubscribeRider = null;
  const unsubscribers = [];
  const bufferedMessages = [];
  let messageQueue = Promise.resolve();

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    cleanupPromise = (async () => {
      const pendingUnsubscribes = unsubscribers.map((unsubscribe) => unsubscribe());
      if (unsubscribeRider) pendingUnsubscribes.push(unsubscribeRider());
      unsubscribeRider = null;
      await Promise.all(pendingUnsubscribes);
    })();
    return cleanupPromise;
  };

  const onClose = () => {
    cleanup().catch((err) => {
      console.error('Tracking stream cleanup failed:', err.message);
    });
  };
  res.once('close', onClose);

  const onMessage = (channel, rawMessage) => {
    if (closed) return;
    if (!snapshotSent) {
      bufferedMessages.push([channel, rawMessage]);
      return;
    }
    messageQueue = messageQueue
      .then(() => processMessage(channel, rawMessage))
      .catch((err) => {
        console.error('Tracking event processing failed:', err.message);
      });
  };

  async function setRiderSubscription(riderId) {
    const nextChannel = riderId ? riderChannel(riderId) : null;
    if (nextChannel === currentRiderChannel) return;

    if (unsubscribeRider) {
      const unsubscribe = unsubscribeRider;
      unsubscribeRider = null;
      currentRiderChannel = null;
      await unsubscribe();
    }
    if (!nextChannel || closed) return;

    const unsubscribe = await subscribeChannel(nextChannel, (message) => {
      onMessage(nextChannel, message);
    });
    if (closed) {
      await unsubscribe();
      return;
    }
    currentRiderChannel = nextChannel;
    unsubscribeRider = unsubscribe;
  }

  async function sendRiderSnapshot() {
    if (!currentOrder.rider_id) return null;
    const location = await getRiderPosition(currentOrder.rider_id);
    if (!location) return null;
    writeEvent(res, 'rider_location', {
      order_id: currentOrder.id,
      rider_id: currentOrder.rider_id,
      ...location,
    });
    return location;
  }

  async function processMessage(channel, rawMessage) {
    if (closed) return;
    let event;
    try {
      event = JSON.parse(rawMessage);
    } catch (err) {
      console.error('Invalid tracking event from Redis:', err.message);
      return;
    }

    if (channel === orderChannel(currentOrder.id) && event.type === 'status') {
      currentOrder.status = event.status;
      if (Object.prototype.hasOwnProperty.call(event, 'rider_id')) {
        currentOrder.rider_id = event.rider_id;
        await setRiderSubscription(event.rider_id);
      }
      if (closed) return;
      writeEvent(res, 'status', {
        order_id: currentOrder.id,
        status: currentOrder.status,
        rider_id: currentOrder.rider_id,
        updated_at: event.updated_at,
      });
      const location = await sendRiderSnapshot();
      writeEvent(res, 'eta', {
        order_id: currentOrder.id,
        eta: calculateEta(currentOrder, location),
      });
      return;
    }

    if (channel === currentRiderChannel && event.type === 'rider_location') {
      const location = { lat: Number(event.lat), lng: Number(event.lng) };
      writeEvent(res, 'rider_location', {
        order_id: currentOrder.id,
        rider_id: currentOrder.rider_id,
        ...location,
        updated_at: event.updated_at,
      });
      writeEvent(res, 'eta', {
        order_id: currentOrder.id,
        eta: calculateEta(currentOrder, location),
      });
    }
  }

  try {
    currentOrder = await getOrder(req.params.id);
    if (!mayTrackOrder(req.user, currentOrder)) {
      throw createError(403, 'FORBIDDEN', 'You do not have access to this order');
    }

    const unsubscribeOrder = await subscribeChannel(
      orderChannel(currentOrder.id),
      (message) => onMessage(orderChannel(currentOrder.id), message)
    );
    if (closed) {
      await unsubscribeOrder();
      return;
    }
    unsubscribers.push(unsubscribeOrder);

    // Re-read after subscribing so status changes during connection setup are not missed.
    currentOrder = await getOrder(req.params.id);
    await setRiderSubscription(currentOrder.rider_id);
    const riderLocation = currentOrder.rider_id
      ? await getRiderPosition(currentOrder.rider_id)
      : null;
    const surge = await getSurgeState();

    if (closed) return;
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    writeEvent(res, 'snapshot', {
      order_id: currentOrder.id,
      status: currentOrder.status,
      rider_id: currentOrder.rider_id,
      ...routePoints(currentOrder),
      rider_location: riderLocation,
      eta: calculateEta(currentOrder, riderLocation),
      surge_level: surge.level,
    });
    snapshotSent = true;
    for (const [channel, message] of bufferedMessages.splice(0)) {
      onMessage(channel, message);
    }

    heartbeat = setInterval(() => {
      if (!closed) res.write(': heartbeat\n\n');
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
  } catch (err) {
    try {
      await cleanup();
    } catch (cleanupErr) {
      console.error('Tracking stream cleanup failed:', cleanupErr.message);
    }
    if (res.headersSent) return res.end();
    next(err);
  }
});

module.exports = router;

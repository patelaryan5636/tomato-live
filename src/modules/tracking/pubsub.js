'use strict';

const redis = require('../../redis/index');

const ORDER_CHANNEL_PREFIX = 'tracking:order:';
const RIDER_CHANNEL_PREFIX = 'tracking:rider:';

let subscriber = null;
const channelListeners = new Map();

function orderChannel(orderId) {
  return `${ORDER_CHANNEL_PREFIX}${orderId}`;
}

function riderChannel(riderId) {
  return `${RIDER_CHANNEL_PREFIX}${riderId}`;
}

function getSubscriber() {
  if (!subscriber) {
    subscriber = redis.duplicate();
    subscriber.on('message', (channel, message) => {
      const state = channelListeners.get(channel);
      if (!state) return;
      for (const listener of state.listeners) {
        try {
          listener(message);
        } catch (err) {
          console.error('Tracking subscriber listener failed:', err.message);
        }
      }
    });
    subscriber.on('error', (err) => {
      console.error('Tracking Redis subscriber error:', err.message);
    });
  }
  return subscriber;
}

async function subscribeChannel(channel, listener) {
  const client = getSubscriber();
  let state = channelListeners.get(channel);

  if (!state) {
    state = {
      listeners: new Set(),
      ready: client.subscribe(channel),
    };
    channelListeners.set(channel, state);
  }
  state.listeners.add(listener);

  try {
    await state.ready;
  } catch (err) {
    state.listeners.delete(listener);
    if (state.listeners.size === 0) channelListeners.delete(channel);
    throw err;
  }

  let active = true;
  return async () => {
    if (!active) return;
    active = false;
    state.listeners.delete(listener);
    if (state.listeners.size === 0 && channelListeners.get(channel) === state) {
      channelListeners.delete(channel);
      await client.unsubscribe(channel);
    }
  };
}

async function publishOrderEvent(orderId, event) {
  await redis.publish(orderChannel(orderId), JSON.stringify(event));
}

async function publishRiderLocation(riderId, location) {
  await redis.publish(riderChannel(riderId), JSON.stringify({
    type: 'rider_location',
    rider_id: riderId,
    ...location,
  }));
}

async function closeTrackingSubscriptions() {
  if (!subscriber) return;
  const client = subscriber;
  subscriber = null;
  channelListeners.clear();
  if (client.status !== 'end') await client.quit();
}

module.exports = {
  orderChannel,
  riderChannel,
  subscribeChannel,
  publishOrderEvent,
  publishRiderLocation,
  closeTrackingSubscriptions,
};

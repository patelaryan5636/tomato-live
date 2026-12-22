'use strict';

const { calculateEta } = require('../tracking/eta');

const DELAY_REASONS = Object.freeze([
  'PAYMENT_PENDING',
  'RESTAURANT_NOT_ACCEPTED',
  'KITCHEN_DELAY',
  'NO_RIDER_AVAILABLE',
  'OFFERS_TIMING_OUT',
  'RIDER_OFFLINE',
  'IN_TRANSIT_DELAY',
  'ON_TIME',
]);

const REASON_DESCRIPTIONS = Object.freeze({
  PAYMENT_PENDING: 'Payment has not been confirmed yet.',
  RESTAURANT_NOT_ACCEPTED: 'The restaurant has not accepted the order yet.',
  KITCHEN_DELAY: 'The restaurant is still preparing the order.',
  NO_RIDER_AVAILABLE: 'A rider has not been assigned yet.',
  OFFERS_TIMING_OUT: 'Rider offers have expired, so dispatch is trying again.',
  RIDER_OFFLINE: "The assigned rider's location has not updated for 60 seconds.",
  IN_TRANSIT_DELAY: 'The trip has taken longer than the estimated travel time.',
  ON_TIME: 'The order is progressing normally.',
});

const RIDER_OFFLINE_AFTER_SECONDS = 60;
const TRANSIT_GRACE_MINUTES = 5;

function eventTime(timeline, eventName) {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    if (timeline[index].event === eventName) {
      const timestamp = new Date(timeline[index].created_at).getTime();
      return Number.isFinite(timestamp) ? timestamp : null;
    }
  }
  return null;
}

function classifyDelay(context, nowMs = Date.now()) {
  const { order, timeline = [], offers = [], riderLastSeen = null } = context;
  if (order.payment_status !== 'PAID') return 'PAYMENT_PENDING';

  if (order.rider_id) {
    const lastSeen = Number(riderLastSeen);
    if (!Number.isFinite(lastSeen) || nowMs / 1000 - lastSeen >= RIDER_OFFLINE_AFTER_SECONDS) {
      return 'RIDER_OFFLINE';
    }
  }

  if (order.status === 'PLACED') return 'RESTAURANT_NOT_ACCEPTED';
  if (order.status === 'ACCEPTED') return 'KITCHEN_DELAY';

  if (order.status === 'READY') {
    if (order.rider_id) return 'ON_TIME';

    const hasLiveOffer = offers.some((offer) =>
      offer.status === 'PENDING' && new Date(offer.expires_at).getTime() > nowMs
    );
    if (hasLiveOffer) return 'ON_TIME';

    const offerTimedOut = offers.some((offer) =>
      offer.status === 'EXPIRED' ||
      offer.status === 'REJECTED' ||
      (offer.status === 'PENDING' && new Date(offer.expires_at).getTime() <= nowMs)
    );
    return offerTimedOut ? 'OFFERS_TIMING_OUT' : 'NO_RIDER_AVAILABLE';
  }

  if (order.status === 'PICKED_UP') {
    const pickedUpAt = eventTime(timeline, 'PICKED_UP');
    const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
    if (!pickedUpAt || pickup.lat == null || pickup.lng == null) return 'ON_TIME';

    const baselineEta = calculateEta(order, pickup);
    if (!baselineEta) return 'ON_TIME';
    const elapsedMinutes = (nowMs - pickedUpAt) / 60_000;
    return elapsedMinutes > baselineEta.minutes + TRANSIT_GRACE_MINUTES
      ? 'IN_TRANSIT_DELAY'
      : 'ON_TIME';
  }

  return 'ON_TIME';
}

module.exports = {
  DELAY_REASONS,
  REASON_DESCRIPTIONS,
  classifyDelay,
};

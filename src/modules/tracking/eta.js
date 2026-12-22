'use strict';

const EARTH_RADIUS_KM = 6371;
const ROUTE_MULTIPLIER = 1.3;
const RIDER_SPEED_KMH = 20;

function distanceKm(from, to) {
  const toRadians = (degrees) => degrees * Math.PI / 180;
  const lat1 = toRadians(Number(from.lat));
  const lat2 = toRadians(Number(to.lat));
  const latDelta = lat2 - lat1;
  const lngDelta = toRadians(Number(to.lng) - Number(from.lng));
  const a = Math.sin(latDelta / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(lngDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function calculateEta(order, riderLocation) {
  if (!riderLocation || !order.rider_id) return null;

  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  let routeDistanceKm;
  let prepRemainingMinutes = 0;

  if (order.status === 'PICKED_UP') {
    routeDistanceKm = distanceKm(riderLocation, drop);
  } else if (order.status === 'READY') {
    const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
    if (pickup.lat == null || pickup.lng == null) return null;
    routeDistanceKm =
      distanceKm(riderLocation, pickup) + distanceKm(pickup, drop);
  } else {
    return null;
  }

  const travelMinutes = routeDistanceKm * ROUTE_MULTIPLIER / RIDER_SPEED_KMH * 60;
  return {
    minutes: Math.ceil(travelMinutes + prepRemainingMinutes),
    distance_km: Number(routeDistanceKm.toFixed(2)),
    prep_remaining_minutes: prepRemainingMinutes,
    calculated_at: new Date().toISOString(),
  };
}

module.exports = { calculateEta, distanceKm };

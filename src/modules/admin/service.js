'use strict';

const db = require('../../db/index');
const { formatOrder } = require('../orders/service');
const { getLastSeen } = require('../riders/location');
const { classifyDelay, DELAY_REASONS } = require('../support/delay');

async function getDelayReport() {
  const { rows } = await db.query(
    `SELECT *
     FROM orders
     WHERE status NOT IN ('DELIVERED', 'CANCELLED')
     ORDER BY updated_at ASC`
  );
  if (rows.length === 0) {
    return {
      delays: [],
      counts: Object.fromEntries(DELAY_REASONS.map((reason) => [reason, 0])),
    };
  }

  const orderIds = rows.map((order) => order.id);
  const [timelineResult, offersResult] = await Promise.all([
    db.query(
      `SELECT order_id, event, created_at, data
       FROM order_events
       WHERE order_id = ANY($1::uuid[])
       ORDER BY created_at ASC`,
      [orderIds]
    ),
    db.query(
      `SELECT order_id, status, expires_at, created_at
       FROM offers
       WHERE order_id = ANY($1::uuid[])
       ORDER BY created_at ASC`,
      [orderIds]
    ),
  ]);

  const timelines = new Map(orderIds.map((id) => [id, []]));
  const offers = new Map(orderIds.map((id) => [id, []]));
  for (const event of timelineResult.rows) timelines.get(event.order_id).push(event);
  for (const offer of offersResult.rows) offers.get(offer.order_id).push(offer);

  const riderIds = [...new Set(rows.map((order) => order.rider_id).filter(Boolean))];
  const riderStates = new Map(await Promise.all(riderIds.map(async (riderId) => {
    return [riderId, await getLastSeen(riderId)];
  })));

  const counts = Object.fromEntries(DELAY_REASONS.map((reason) => [reason, 0]));
  const delays = [];
  const nowMs = Date.now();
  for (const row of rows) {
    const order = formatOrder(row);
    const reason = classifyDelay({
      order,
      timeline: timelines.get(order.id),
      offers: offers.get(order.id),
      riderLastSeen: riderStates.get(order.rider_id) ?? null,
    }, nowMs);
    counts[reason] += 1;
    if (reason !== 'ON_TIME') {
      delays.push({
        order_id: order.id,
        status: order.status,
        delay_reason: reason,
        updated_at: order.updated_at,
      });
    }
  }

  return { delays, counts };
}

module.exports = { getDelayReport };

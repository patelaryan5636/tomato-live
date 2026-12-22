'use strict';

const db = require('../../db/index');
const { createError } = require('../../middleware/errorHandler');
const { getOrder } = require('../orders/service');
const { getLastSeen, getRiderPosition } = require('../riders/location');
const { classifyDelay, REASON_DESCRIPTIONS } = require('./delay');
const {
  generateAnswer,
  hasConflictingStatus,
  isPromptOverrideAttempt,
} = require('./model');

const STATUS_DESCRIPTIONS = Object.freeze({
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted by the restaurant and is being prepared',
  READY: 'is ready for pickup',
  PICKED_UP: 'has been picked up and is on the way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'has been cancelled',
});

async function loadOrderContext(order) {
  const [timelineResult, offersResult, riderState] = await Promise.all([
    db.query(
      `SELECT event, created_at, data
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [order.id]
    ),
    db.query(
      `SELECT status, expires_at, created_at
       FROM offers
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [order.id]
    ),
    order.rider_id
      ? Promise.all([getRiderPosition(order.rider_id), getLastSeen(order.rider_id)])
      : Promise.resolve([null, null]),
  ]);
  const context = {
    order,
    timeline: timelineResult.rows,
    offers: offersResult.rows,
    riderLocation: riderState[0],
    riderLastSeen: riderState[1],
  };
  context.delayReason = classifyDelay(context);
  return context;
}

function createToolHandlers() {
  return {
    get_order: (_args, context) => {
      const { order } = context;
      return {
        status: order.status,
        payment_status: order.payment_status,
      };
    },
    get_order_timeline: (_args, context) => context.timeline.map(({ event, created_at }) => ({
      event,
      created_at,
    })),
    get_rider_location: (_args, context) => context.order.rider_id
      ? {
        location_available: Boolean(context.riderLocation),
        seconds_since_last_ping: context.riderLastSeen == null
          ? null
          : Math.max(0, Math.floor(Date.now() / 1000 - context.riderLastSeen)),
      }
      : null,
    classify_delay: (_args, context) => ({
      reason: context.delayReason,
      explanation: REASON_DESCRIPTIONS[context.delayReason],
    }),
  };
}

function fallbackAnswer(context) {
  const { status } = context.order;
  const statusDescription = STATUS_DESCRIPTIONS[status] || `has status ${status}`;
  const reasonDescription = REASON_DESCRIPTIONS[context.delayReason] ||
    `The current delay reason is ${context.delayReason}.`;
  return `Your order ${statusDescription} (status: ${status}). ` +
    `Reason: ${reasonDescription}`;
}

function getQuestionIntent(question) {
  if (/\b(why|late|delay|taking too long)\b/i.test(question)) {
    return 'Explain the current server-computed delay reason.';
  }
  if (/\b(where|location|track|rider)\b/i.test(question)) {
    return 'Give a brief order progress update without coordinates.';
  }
  return 'Give a brief order status update.';
}

async function answerOrderQuestion(customerId, orderId, question) {
  const order = await getOrder(orderId);
  if (order.customer_id !== customerId) {
    throw createError(403, 'FORBIDDEN', 'You can only ask about your own order');
  }

  const context = await loadOrderContext(order);
  let answer = null;
  if (!isPromptOverrideAttempt(question)) {
    try {
      answer = await generateAnswer(getQuestionIntent(question), context, createToolHandlers());
    } catch (err) {
      console.error('AI support model request failed; using data-backed fallback:', err.name);
    }
  }

  if (!answer || hasConflictingStatus(answer, order.status)) {
    answer = fallbackAnswer(context);
  }

  return {
    order_id: order.id,
    answer,
    status: order.status,
    delay_reason: context.delayReason,
  };
}

module.exports = {
  answerOrderQuestion,
  loadOrderContext,
  fallbackAnswer,
};

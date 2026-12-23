#!/usr/bin/env node
'use strict';

require('dotenv').config();
const crypto = require('crypto');

const DEFAULTS = {
  baseUrl: process.env.BASE_URL || 'http://localhost:3000',
  riders: 100,
  orders: 300,
  minutes: 2,
  riderCapacity: 2,
  pollIntervalMs: 5000,
  locationIntervalMs: 5000,
  orderConcurrency: 5,
  ignoreRate: 0.1,
  requestTimeoutMs: 10000,
  drainSeconds: 60,
};

let printRunDiagnostics = null;

function parseArgs(args) {
  const options = { ...DEFAULTS };
  const flags = {
    '--base-url': ['baseUrl', String],
    '--riders': ['riders', Number],
    '--orders': ['orders', Number],
    '--minutes': ['minutes', Number],
    '--rider-capacity': ['riderCapacity', Number],
    '--poll-interval-ms': ['pollIntervalMs', Number],
    '--location-interval-ms': ['locationIntervalMs', Number],
    '--order-concurrency': ['orderConcurrency', Number],
    '--ignore-rate': ['ignoreRate', Number],
    '--request-timeout-ms': ['requestTimeoutMs', Number],
    '--drain-seconds': ['drainSeconds', Number],
  };

  for (let i = 0; i < args.length; i++) {
    const [flag, inlineValue] = args[i].split(/=(.*)/s, 2);
    if (flag === '--help' || flag === '-h') {
      options.help = true;
      continue;
    }

    const definition = flags[flag];
    if (!definition) throw new Error(`Unknown option: ${flag}`);

    const value = inlineValue === undefined ? args[++i] : inlineValue;
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    options[definition[0]] = definition[1](value);
  }

  if (options.help) return options;
  for (const name of [
    'riders', 'orders', 'minutes', 'riderCapacity', 'pollIntervalMs',
    'locationIntervalMs', 'orderConcurrency', 'requestTimeoutMs', 'drainSeconds',
  ]) {
    if (!Number.isFinite(options[name]) || options[name] <= 0) {
      throw new Error(`--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be positive`);
    }
  }
  if (!Number.isInteger(options.riders) || options.riders > 200) {
    throw new Error('--riders must be an integer from 1 to 200');
  }
  if (!Number.isInteger(options.orders)) throw new Error('--orders must be a positive integer');
  if (!Number.isInteger(options.riderCapacity) || options.riderCapacity > 20) {
    throw new Error('--rider-capacity must be an integer from 1 to 20');
  }
  if (!Number.isInteger(options.orderConcurrency)) {
    throw new Error('--order-concurrency must be a positive integer');
  }
  if (!Number.isInteger(options.pollIntervalMs) || !Number.isInteger(options.locationIntervalMs)) {
    throw new Error('Polling and location intervals must be whole milliseconds');
  }
  if (!Number.isInteger(options.requestTimeoutMs) || !Number.isInteger(options.drainSeconds)) {
    throw new Error('Request timeout and drain time must be whole numbers');
  }
  if (!Number.isFinite(options.ignoreRate) || options.ignoreRate < 0 || options.ignoreRate > 1) {
    throw new Error('--ignore-rate must be between 0 and 1');
  }
  const baseUrl = new URL(options.baseUrl);
  if (!['http:', 'https:'].includes(baseUrl.protocol)) {
    throw new Error('--base-url must use http or https');
  }
  options.baseUrl = baseUrl.toString().replace(/\/+$/, '');
  return options;
}

function printHelp() {
  console.log(`Usage: npm run simulate -- [options]

Options:
  --base-url URL                 API root (default: BASE_URL or localhost:3000)
  --riders N                     Rider count (default: 100; max: 200)
  --orders N                     Order count (default: 300)
  --minutes N                    Spread order creation over this duration (default: 2)
  --rider-capacity N             Capacity per rider (default: 2)
  --poll-interval-ms N           Rider offer polling interval (default: 5000)
  --location-interval-ms N       Rider location update interval (default: 5000)
  --order-concurrency N          Concurrent order pipelines (default: 5)
  --ignore-rate N                Fraction of offers intentionally ignored (default: 0.1)
  --request-timeout-ms N         Per-request timeout (default: 10000)
  --drain-seconds N              Wait for dispatch and delivery (default: 60)`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(fraction * sorted.length) - 1];
}

function printPhaseTiming(label, values) {
  const average = values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
  const p95 = percentile(values, 0.95);
  const formatSeconds = (milliseconds) => `${(milliseconds / 1000).toFixed(2)} s`;
  console.log(
    `${label}: ${values.length} samples; average ${average === null ? 'n/a' : formatSeconds(average)}; ` +
    `p95 ${p95 === null ? 'n/a' : formatSeconds(p95)}`
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const webhookSecret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
  const runId = crypto.randomUUID();
  const baseLat = 12.9716;
  const baseLng = 77.5946;
  const restaurantsCount = Math.min(10, options.orders, 200);
  const customersCount = Math.min(options.riders, options.orders, 200);
  const errorCounts = new Map();
  const errorSamples = [];
  const firstFailure = { recorded: false, status: null, body: null };
  const sensitiveValues = [
    webhookSecret,
    process.env.JWT_SECRET,
    process.env.DATABASE_URL,
    process.env.REDIS_URL,
    process.env.LLM_API_KEY,
    process.env.ADMIN_PASSWORD,
  ].filter((value) => typeof value === 'string' && value.length > 0);
  const steps = {
    ordersCreated: { label: 'orders created', succeeded: 0, failed: 0 },
    riderLocations: { label: 'rider locations', succeeded: 0, failed: 0 },
    paymentWebhook: { label: 'payment webhook', succeeded: 0, failed: 0 },
    restaurantAccept: { label: 'restaurant accept', succeeded: 0, failed: 0 },
    ready: { label: 'ready', succeeded: 0, failed: 0 },
    offersPolled: { label: 'offers polled', succeeded: 0, failed: 0 },
    offersAccepted: { label: 'offers accepted', succeeded: 0, failed: 0 },
    pickup: { label: 'pickup', succeeded: 0, failed: 0 },
    deliver: { label: 'deliver', succeeded: 0, failed: 0 },
  };
  const acceptedRidersByOrder = new Map();
  const activeOrdersByRider = new Map();
  const peakActiveByRider = new Map();
  const recordById = new Map();
  const orderIndexById = new Map();
  const offerObservedAtById = new Map();
  const phaseDurations = {
    readyToOfferMs: [],
    offerToAcceptMs: [],
    acceptedToDeliveredMs: [],
  };
  const ignoredOfferIds = new Set();
  const deliberatelyIgnoredOrders = new Set();
  const records = [];
  let stopping = false;
  let createdCount = 0;
  let deliberateIgnores = 0;

  function redactResponseBody(value) {
    if (Array.isArray(value)) return value.map(redactResponseBody);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        key,
        /token|secret|password|authorization|signature|api.?key/i.test(key)
          ? '[REDACTED]'
          : redactResponseBody(child),
      ]));
    }
    if (typeof value === 'string') {
      return sensitiveValues.reduce(
        (text, secret) => text.split(secret).join('[REDACTED]'),
        value.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
      );
    }
    return value;
  }

  function recordError(key, message, details = {}) {
    errorCounts.set(key, (errorCounts.get(key) || 0) + 1);
    if (errorSamples.length < 3) errorSamples.push(`${key}: ${message}`);
    if (!firstFailure.recorded) {
      firstFailure.recorded = true;
      firstFailure.status = details.status ?? null;
      firstFailure.body = details.body === undefined
        ? null
        : redactResponseBody(details.body);
    }
  }

  function recordStep(name, succeeded, response, failureMessage) {
    const step = steps[name];
    step[succeeded ? 'succeeded' : 'failed'] += 1;
    if (!succeeded && response?.ok && failureMessage) {
      recordError(`step:${name}`, failureMessage, {
        status: response.status,
        body: response.body,
      });
    }
  }

  function printDiagnostics() {
    console.log('\nStep results');
    for (const step of Object.values(steps)) {
      console.log(`${step.label}: ${step.succeeded} succeeded, ${step.failed} failed`);
    }
    if (firstFailure.recorded) {
      const status = firstFailure.status === null ? 'unavailable' : `HTTP ${firstFailure.status}`;
      const body = firstFailure.body === null
        ? '[no response body]'
        : JSON.stringify(firstFailure.body);
      console.log(`First failing response body (${status}): ${body}`);
    }
  }

  printRunDiagnostics = printDiagnostics;

  function urlFor(path) {
    return new URL(path.replace(/^\/+/, ''), `${options.baseUrl}/`);
  }

  async function request(path, {
    method = 'GET', token, body, rawBody, headers = {},
  } = {}) {
    const requestHeaders = { ...headers };
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
    if (body !== undefined || rawBody !== undefined) {
      requestHeaders['Content-Type'] = 'application/json';
    }

    let response;
    try {
      response = await fetch(urlFor(path), {
        method,
        headers: requestHeaders,
        body: rawBody === undefined
          ? (body === undefined ? undefined : JSON.stringify(body))
          : rawBody,
        signal: AbortSignal.timeout(options.requestTimeoutMs),
      });
    } catch (error) {
      recordError('network', error.message, {
        body: { network_error: error.name || 'Request failed' },
      });
      return { ok: false, status: null, body: null, error };
    }

    let text;
    try {
      text = await response.text();
    } catch (error) {
      recordError('network', error.message, {
        status: response.status,
        body: { network_error: error.name || 'Response read failed' },
      });
      return { ok: false, status: response.status, body: null, error };
    }
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        recordError('invalid-json', `HTTP ${response.status} returned a non-JSON body`, {
          status: response.status,
          body: text.slice(0, 2000),
        });
      }
    }
    if (!response.ok) {
      recordError(String(response.status), parsed?.error?.message || response.statusText, {
        status: response.status,
        body: parsed === null ? text.slice(0, 2000) : parsed,
      });
    }
    return { ok: response.ok, status: response.status, body: parsed };
  }

  async function runWithConcurrency(items, limit, handler) {
    let nextIndex = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        await handler(items[index], index);
      }
    }));
  }

  async function putLocation(rider) {
    const lat = baseLat + (Math.random() - 0.5) * 0.01;
    const lng = baseLng + (Math.random() - 0.5) * 0.01;
    const result = await request(`api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat, lng },
    });
    recordStep('riderLocations', result.ok, result, 'Location request returned an invalid success response');
    return result;
  }

  async function createOrder(index, actors) {
    const customer = actors.customers[index % actors.customers.length];
    const restaurant = actors.restaurants[index % actors.restaurants.length];
    const record = {
      index,
      customer,
      id: null,
      readyAt: null,
      firstOfferObservedAt: null,
      readyToOfferRecorded: false,
      acceptedAt: null,
      deliveryDone: false,
    };

    const created = await request('api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': `${runId}-${index}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Simulator meal', price: 250, quantity: 1 }],
        drop: {
          lat: baseLat + (Math.random() - 0.5) * 0.01,
          lng: baseLng + (Math.random() - 0.5) * 0.01,
        },
      },
    });
    const orderCreated = created.ok && Boolean(created.body?.id);
    recordStep('ordersCreated', orderCreated, created, 'Order response did not contain an id');
    if (!orderCreated) return;

    createdCount++;
    record.id = created.body.id;
    records.push(record);
    recordById.set(record.id, record);
    orderIndexById.set(record.id, index);

    const webhookBody = JSON.stringify({
      id: `evt_${runId}_${index}`,
      type: 'payment.succeeded',
      data: { order_id: record.id, amount: created.body.total },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto
      .createHmac('sha256', webhookSecret)
      .update(`${timestamp}.${webhookBody}`)
      .digest('hex');
    const paid = await request('api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': `t=${timestamp},v1=${signature}` },
      rawBody: webhookBody,
    });
    const paymentSucceeded = paid.ok && paid.body?.received === true;
    recordStep(
      'paymentWebhook',
      paymentSucceeded,
      paid,
      'Webhook returned success without received=true'
    );
    if (!paymentSucceeded) return;

    const accepted = await request(`api/orders/${record.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    const restaurantAccepted = accepted.ok && accepted.body?.status === 'ACCEPTED';
    recordStep(
      'restaurantAccept',
      restaurantAccepted,
      accepted,
      'Status response was not ACCEPTED'
    );
    if (!restaurantAccepted) return;

    const ready = await request(`api/orders/${record.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    const orderReady = ready.ok && ready.body?.status === 'READY';
    recordStep('ready', orderReady, ready, 'Status response was not READY');
    if (orderReady) {
      record.readyAt = Date.now();
      if (record.firstOfferObservedAt !== null && !record.readyToOfferRecorded) {
        phaseDurations.readyToOfferMs.push(
          Math.max(0, record.firstOfferObservedAt - record.readyAt)
        );
        record.readyToOfferRecorded = true;
      }
    }
  }

  async function riderPollLoop(rider) {
    const ignoreEvery = options.ignoreRate > 0
      ? Math.max(1, Math.round(1 / options.ignoreRate))
      : Infinity;

    while (!stopping) {
      const response = await request(`api/riders/${rider.id}/offers`, { token: rider.token });
      const offersPolled = response.ok && Array.isArray(response.body?.offers);
      recordStep('offersPolled', offersPolled, response, 'Offer response did not contain an offers array');
      if (offersPolled) {
        for (const offer of response.body.offers) {
          if (stopping) break;
          if (!offerObservedAtById.has(offer.offer_id)) {
            const observedAt = Date.now();
            offerObservedAtById.set(offer.offer_id, observedAt);
            const observedRecord = recordById.get(offer.order_id);
            if (observedRecord && observedRecord.firstOfferObservedAt === null) {
              observedRecord.firstOfferObservedAt = observedAt;
              if (observedRecord.readyAt !== null && !observedRecord.readyToOfferRecorded) {
                phaseDurations.readyToOfferMs.push(
                  Math.max(0, observedAt - observedRecord.readyAt)
                );
                observedRecord.readyToOfferRecorded = true;
              }
            }
          }
          const orderIndex = orderIndexById.get(offer.order_id);
          if (ignoredOfferIds.has(offer.offer_id)) continue;
          if (
            !deliberatelyIgnoredOrders.has(offer.order_id) &&
            ignoreEvery !== Infinity &&
            orderIndex !== undefined &&
            orderIndex % ignoreEvery === 0
          ) {
            ignoredOfferIds.add(offer.offer_id);
            deliberatelyIgnoredOrders.add(offer.order_id);
            deliberateIgnores++;
            continue;
          }

          const accepted = await request(
            `api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            { method: 'POST', token: rider.token, body: {} }
          );
          const offerAccepted = accepted.ok &&
            accepted.body?.id === offer.order_id &&
            accepted.body?.rider_id === rider.id;
          recordStep(
            'offersAccepted',
            offerAccepted,
            accepted,
            'Accept response did not identify this order and rider'
          );
          if (!offerAccepted) continue;

          const assignedRiderId = accepted.body.rider_id;
          if (assignedRiderId) {
            if (!acceptedRidersByOrder.has(offer.order_id)) {
              acceptedRidersByOrder.set(offer.order_id, new Set());
            }
            acceptedRidersByOrder.get(offer.order_id).add(assignedRiderId);
          }

          const record = recordById.get(offer.order_id);
          const acceptedAt = Date.now();
          const offerObservedAt = offerObservedAtById.get(offer.offer_id);
          if (offerObservedAt !== undefined) {
            phaseDurations.offerToAcceptMs.push(
              Math.max(0, acceptedAt - offerObservedAt)
            );
          }
          if (record && record.assignedAt === undefined) {
            record.assignedAt = acceptedAt;
            record.acceptedAt = acceptedAt;
          }
          if (assignedRiderId) {
            if (!activeOrdersByRider.has(assignedRiderId)) {
              activeOrdersByRider.set(assignedRiderId, new Set());
            }
            const activeOrders = activeOrdersByRider.get(assignedRiderId);
            activeOrders.add(offer.order_id);
            peakActiveByRider.set(
              assignedRiderId,
              Math.max(peakActiveByRider.get(assignedRiderId) || 0, activeOrders.size)
            );
          }

          const pickup = await request(`api/orders/${offer.order_id}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'PICKED_UP' },
          });
          const orderPickedUp = pickup.ok && pickup.body?.status === 'PICKED_UP';
          recordStep('pickup', orderPickedUp, pickup, 'Status response was not PICKED_UP');
          if (!orderPickedUp) continue;
          const delivered = await request(`api/orders/${offer.order_id}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'DELIVERED' },
          });
          const orderDelivered = delivered.ok && delivered.body?.status === 'DELIVERED';
          recordStep('deliver', orderDelivered, delivered, 'Status response was not DELIVERED');
          if (orderDelivered) {
            if (record) {
              record.deliveryDone = true;
              if (record.acceptedAt !== null) {
                phaseDurations.acceptedToDeliveredMs.push(
                  Math.max(0, Date.now() - record.acceptedAt)
                );
              }
            }
            activeOrdersByRider.get(assignedRiderId)?.delete(offer.order_id);
          }
        }
      }
      await sleep(options.pollIntervalMs + Math.floor(Math.random() * options.pollIntervalMs / 4));
    }
  }

  function locationLoop(rider) {
    return (async () => {
      while (!stopping) {
        await sleep(options.locationIntervalMs);
        if (!stopping) await putLocation(rider);
      }
    })();
  }

  console.log(`Starting simulator against ${options.baseUrl}`);
  console.log(`Actors: ${options.riders} riders, ${restaurantsCount} restaurants, ${customersCount} customers`);
  console.log(`Orders: ${options.orders} over ${options.minutes} minute(s); poll ${options.pollIntervalMs} ms; locations ${options.locationIntervalMs} ms`);

  const actorResponse = await request('api/eval/actors', {
    method: 'POST',
    body: {
      riders: options.riders,
      restaurants: restaurantsCount,
      customers: customersCount,
      near: { lat: baseLat, lng: baseLng },
      rider_capacity: options.riderCapacity,
    },
  });
  if (!actorResponse.ok) {
    throw new Error(`Actor setup failed${actorResponse.status ? ` with HTTP ${actorResponse.status}` : ''}`);
  }
  const actors = actorResponse.body;
  if (
    !Array.isArray(actors?.riders) || actors.riders.length !== options.riders ||
    !Array.isArray(actors?.restaurants) || !actors.restaurants.length ||
    !Array.isArray(actors?.customers) || !actors.customers.length
  ) {
    recordError('actor-response', 'Actor setup response did not contain the requested actors', {
      status: actorResponse.status,
      body: actorResponse.body,
    });
    throw new Error('Actor setup response did not contain the requested actors');
  }

  await runWithConcurrency(actors.riders, 10, putLocation);

  const workerPromises = [
    ...actors.riders.map(riderPollLoop),
    ...actors.riders.map(locationLoop),
  ];
  const startTime = Date.now();
  const scheduleDurationMs = options.minutes * 60 * 1000;
  let nextOrder = 0;
  const orderWorkers = Array.from(
    { length: Math.min(options.orderConcurrency, options.orders) },
    async () => {
      while (nextOrder < options.orders) {
        const index = nextOrder++;
        const dueAt = startTime + (index * scheduleDurationMs) / options.orders;
        await sleep(Math.max(0, dueAt - Date.now()));
        try {
          await createOrder(index, actors);
        } catch (error) {
          recordError('simulator', error.message);
        }
      }
    }
  );
  await Promise.all(orderWorkers);

  const drainDeadline = Date.now() + options.drainSeconds * 1000;
  while (
    Date.now() < drainDeadline &&
    records.some((record) => record.readyAt && !record.deliveryDone)
  ) {
    await sleep(1000);
  }

  stopping = true;
  await Promise.allSettled(workerPromises);

  const finalOrders = [];
  await runWithConcurrency(records, 10, async (record) => {
    const result = await request(`api/orders/${record.id}`, { token: record.customer.token });
    if (result.ok && result.body?.id) finalOrders.push(result.body);
  });

  const activeByRider = new Map(actors.riders.map((rider) => [rider.id, 0]));
  const capacityByRider = new Map(actors.riders.map((rider) => [rider.id, rider.capacity]));
  const finalOrderById = new Map(finalOrders.map((order) => [order.id, order]));
  const assignedTimes = [];
  let assignedCount = 0;
  let deliveredCount = 0;
  let doubleAssignments = 0;

  for (const order of finalOrders) {
    if (!order.rider_id) continue;
    assignedCount++;
    if (order.status === 'DELIVERED') deliveredCount++;
    if (!['DELIVERED', 'CANCELLED'].includes(order.status)) {
      activeByRider.set(order.rider_id, (activeByRider.get(order.rider_id) || 0) + 1);
    }

    const record = recordById.get(order.id);
    if (record?.readyAt && record.assignedAt) {
      assignedTimes.push(Math.max(0, record.assignedAt - record.readyAt));
    }
  }

  for (const [orderId, acceptedRiders] of acceptedRidersByOrder) {
    const finalOrder = finalOrderById.get(orderId);
    if (
      acceptedRiders.size > 1 ||
      (finalOrder && !acceptedRiders.has(finalOrder.rider_id))
    ) {
      doubleAssignments++;
    }
  }

  const capacityViolations = actors.riders.reduce((violations, rider) => {
    const activeAtEnd = activeByRider.get(rider.id) || 0;
    const peakActive = peakActiveByRider.get(rider.id) || 0;
    return violations + Math.max(
      0,
      peakActive - capacityByRider.get(rider.id),
      activeAtEnd - capacityByRider.get(rider.id)
    );
  }, 0);
  const averageAssignmentMs = assignedTimes.length
    ? assignedTimes.reduce((sum, value) => sum + value, 0) / assignedTimes.length
    : null;
  const p95AssignmentMs = percentile(assignedTimes, 0.95);
  const sortedErrors = [...errorCounts.entries()].sort(([a], [b]) => a.localeCompare(b));
  const incompleteOrders = records.filter((record) => !record.deliveryDone).length;

  console.log('\nSimulation results');
  console.log(`Orders created: ${createdCount}`);
  console.log(`Orders fetched for verification: ${finalOrders.length}`);
  console.log(`Assigned: ${assignedCount}`);
  console.log(`Delivered: ${deliveredCount}`);
  console.log(`Not delivered: ${incompleteOrders}`);
  console.log(`Double assignments: ${doubleAssignments}`);
  console.log(`Capacity violations: ${capacityViolations}`);
  console.log(`Average assignment time: ${averageAssignmentMs === null ? 'n/a' : `${(averageAssignmentMs / 1000).toFixed(2)} s`}`);
  console.log(`p95 assignment time: ${p95AssignmentMs === null ? 'n/a' : `${(p95AssignmentMs / 1000).toFixed(2)} s`}`);
  printPhaseTiming(
    'READY to offer created (first-poll observation proxy)',
    phaseDurations.readyToOfferMs
  );
  printPhaseTiming('Offer created to accepted (first-poll observation proxy)', phaseDurations.offerToAcceptMs);
  printPhaseTiming('Accepted to delivered', phaseDurations.acceptedToDeliveredMs);
  console.log(`Error count by status code: ${sortedErrors.length ? sortedErrors.map(([status, count]) => `${status}=${count}`).join(', ') : 'none'}`);
  console.log(`Offers deliberately ignored: ${deliberateIgnores}`);
  if (errorSamples.length) {
    console.log('Sample errors:');
    for (const sample of errorSamples) console.log(`  ${sample}`);
  }
  printDiagnostics();
  const failedSteps = Object.values(steps)
    .reduce((sum, step) => sum + step.failed, 0);

  if (
    doubleAssignments > 0 ||
    capacityViolations > 0 ||
    createdCount !== options.orders ||
    finalOrders.length !== createdCount ||
    deliveredCount !== createdCount ||
    incompleteOrders > 0 ||
    failedSteps > 0 ||
    errorCounts.size > 0
  ) {
    process.exitCode = 1;
  }
}

try {
  main().catch((error) => {
    if (printRunDiagnostics) printRunDiagnostics();
    console.error(`Simulation failed: ${error.message}`);
    process.exitCode = 1;
  });
} catch (error) {
  console.error(error.message);
  printHelp();
  process.exitCode = 1;
}

'use strict';

jest.mock('bullmq', () => ({
  Worker: jest.fn(),
}));
jest.mock('../src/modules/dispatch/service', () => ({
  tryCreateOffer: jest.fn(),
  addToDispatchSet: jest.fn(),
  advanceDispatchRound: jest.fn(),
  removeFromDispatchSet: jest.fn(),
}));
jest.mock('../src/modules/riders/offerCache', () => ({
  removeCachedRiderOffer: jest.fn(),
}));
jest.mock('../src/modules/dispatch/scheduler', () => ({
  triggerDispatch: jest.fn(),
}));
jest.mock('../src/queue/index', () => ({
  createQueueConnection: jest.fn(),
  DISPATCH_QUEUE_NAME: 'dispatch',
  DISPATCH_QUEUE_PREFIX: 'bull',
}));
jest.mock('../src/db/index', () => ({
  query: jest.fn(),
}));

const {
  tryCreateOffer,
  addToDispatchSet,
  advanceDispatchRound,
  removeFromDispatchSet,
} = require('../src/modules/dispatch/service');
const db = require('../src/db/index');
const { removeCachedRiderOffer } = require('../src/modules/riders/offerCache');
const { processJob } = require('../src/modules/dispatch/worker');

beforeEach(() => {
  jest.clearAllMocks();
});

test('NO_RIDER leaves the order pending and does not enqueue a retry', async () => {
  tryCreateOffer.mockResolvedValue({ offered: false, reason: 'NO_RIDER' });

  await processJob({
    name: 'offer-order',
    data: { orderId: 'order-1', attemptRound: 2 },
  });

  expect(tryCreateOffer).toHaveBeenCalledWith('order-1', 2);
  expect(removeFromDispatchSet).not.toHaveBeenCalled();
  expect(advanceDispatchRound).not.toHaveBeenCalled();
});

test('ALL_TRIED advances the round without creating a retry job', async () => {
  tryCreateOffer.mockResolvedValue({ offered: false, reason: 'ALL_TRIED' });

  await processJob({
    name: 'offer-order',
    data: { orderId: 'order-2', attemptRound: 4 },
  });

  expect(advanceDispatchRound).toHaveBeenCalledWith('order-2', 4);
});

test('expired offers return to pending for the bounded sweeper', async () => {
  db.query.mockResolvedValue({ rowCount: 1, rows: [{ rider_id: 'rider-3' }] });

  await processJob({
    name: 'expire-offer',
    data: { orderId: 'order-3', offerId: 'offer-3', attemptRound: 5 },
  });

  expect(addToDispatchSet).toHaveBeenCalledWith('order-3', 5);
  expect(removeCachedRiderOffer).toHaveBeenCalledWith(
    'rider-3',
    'offer-3',
    'order-3'
  );
});

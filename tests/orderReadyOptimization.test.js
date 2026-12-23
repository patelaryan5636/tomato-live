'use strict';

jest.mock('../src/db/index', () => ({
  connect: jest.fn(),
}));

const db = require('../src/db/index');
const { updateOrderStatus } = require('../src/modules/orders/service');

test('READY transition uses one SQL statement inside its transaction', async () => {
  const readyRow = {
    id: 'order-1',
    status: 'ACCEPTED',
    updated_status: 'READY',
    ready_updated_at: new Date(),
    changed: true,
    total: '250',
    payment_status: 'PAID',
    restaurant_id: 'restaurant-1',
    customer_id: 'customer-1',
    rider_id: null,
    items: [],
    pickup_lat: '12.9',
    pickup_lng: '77.5',
    drop_lat: '12.91',
    drop_lng: '77.51',
    created_at: new Date(),
  };
  const client = {
    query: jest.fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rows: [readyRow] })
      .mockResolvedValueOnce({}),
    release: jest.fn(),
  };
  db.connect.mockResolvedValue(client);
  const committed = jest.fn();

  const order = await updateOrderStatus(
    'order-1',
    'READY',
    { id: 'restaurant-1', role: 'restaurant' },
    committed
  );

  expect(order.status).toBe('READY');
  expect(client.query).toHaveBeenCalledTimes(3);
  expect(client.query.mock.calls[1][0]).toContain('WITH locked AS MATERIALIZED');
  expect(committed).toHaveBeenCalledWith('order-1', 'READY', []);
  expect(client.release).toHaveBeenCalledTimes(1);
});

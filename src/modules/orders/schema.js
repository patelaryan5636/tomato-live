'use strict';

const { z } = require('zod');

// POST /api/orders body
const createOrderSchema = z.object({
  // Accept both snake_case and camelCase per spec §7
  restaurant_id: z.string().uuid('restaurant_id must be a UUID').optional(),
  restaurantId:  z.string().uuid('restaurantId must be a UUID').optional(),
  items: z.array(
    z.object({
      name:     z.string().min(1),
      price:    z.number().positive('price must be positive'),
      quantity: z.coerce.number().int().min(1, 'quantity must be at least 1'),
    })
  ).min(1, 'Order must have at least one item'),
  drop: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }).optional(),
}).passthrough() // be lenient about extra fields
  .refine(
    (d) => d.restaurant_id || d.restaurantId,
    { message: 'restaurant_id is required' }
  );

// POST /api/orders/:id/status body
const updateStatusSchema = z.object({
  status: z.enum(
    ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
    { errorMap: () => ({ message: 'Invalid status value' }) }
  ),
}).passthrough();

module.exports = { createOrderSchema, updateStatusSchema };

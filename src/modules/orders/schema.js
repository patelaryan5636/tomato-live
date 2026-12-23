'use strict';

const { z } = require('zod');

const createOrderSchema = z.preprocess((input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;

  const normalized = { ...input };
  if (normalized.items && Array.isArray(normalized.items)) {
    normalized.items = normalized.items.map((item) => {
      if (!item || typeof item !== 'object') return item;
      return {
        ...item,
        price: item.price ?? item.unit_price,
        quantity: item.quantity ?? item.qty,
      };
    });
  }

  if (!normalized.drop) {
    if (normalized.latitude != null && normalized.longitude != null) {
      normalized.drop = { lat: normalized.latitude, lng: normalized.longitude };
    } else if (normalized.drop_lat != null && normalized.drop_lng != null) {
      normalized.drop = { lat: normalized.drop_lat, lng: normalized.drop_lng };
    }
  } else if (typeof normalized.drop === 'object') {
    normalized.drop = {
      ...normalized.drop,
      lat: normalized.drop.lat ?? normalized.drop.latitude,
      lng: normalized.drop.lng ?? normalized.drop.longitude,
    };
  }
  return normalized;
}, z.object({
  restaurant_id: z.string().uuid('restaurant_id must be a UUID').optional(),
  restaurantId: z.string().uuid('restaurantId must be a UUID').optional(),
  items: z.array(
    z.object({
      name: z.string().min(1).optional(),
      price: z.coerce.number().positive('price must be positive'),
      quantity: z.coerce.number().int().min(1, 'quantity must be at least 1'),
    }).passthrough()
  ).min(1, 'Order must have at least one item'),
  drop: z.object({
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
  }).passthrough().optional(),
}).passthrough()).transform((body) => ({
  restaurant_id: body.restaurant_id || body.restaurantId,
  items: body.items.map(({ name, price, quantity }) => ({
    ...(name !== undefined ? { name } : {}),
    price,
    quantity,
  })),
  ...(body.drop ? { drop: { lat: body.drop.lat, lng: body.drop.lng } } : {}),
})).refine(
  (d) => d.restaurant_id,
  { message: 'restaurant_id is required' }
);

// POST /api/orders/:id/status body
const updateStatusSchema = z.object({
  status: z.string().trim().transform((value) => value.toUpperCase()).pipe(z.enum(
    ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
    { errorMap: () => ({ message: 'Invalid status value' }) }
  )),
}).passthrough();

module.exports = { createOrderSchema, updateStatusSchema };

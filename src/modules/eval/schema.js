'use strict';

const { z } = require('zod');

const evalActorsSchema = z.object({
  riders: z.coerce.number().int().min(1).max(200),
  restaurants: z.coerce.number().int().min(1).max(200),
  customers: z.coerce.number().int().min(1).max(200),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.coerce.number().int().min(1).max(20).default(2),
});

module.exports = { evalActorsSchema };

'use strict';

const { z } = require('zod');

const locationSchema = z.preprocess((input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  return {
    ...input,
    lat: input.lat ?? input.latitude,
    lng: input.lng ?? input.longitude,
  };
}, z.object({
  lat: z.coerce.number({ required_error: 'lat is required', invalid_type_error: 'lat must be a number' })
        .min(-90, 'lat must be >= -90')
        .max(90,  'lat must be <= 90'),
  lng: z.coerce.number({ required_error: 'lng is required', invalid_type_error: 'lng must be a number' })
        .min(-180, 'lng must be >= -180')
        .max(180,  'lng must be <= 180'),
}).passthrough());

module.exports = { locationSchema };

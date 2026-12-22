'use strict';

const { z } = require('zod');

const locationSchema = z.object({
  lat: z.number({ required_error: 'lat is required', invalid_type_error: 'lat must be a number' })
        .min(-90, 'lat must be >= -90')
        .max(90,  'lat must be <= 90'),
  lng: z.number({ required_error: 'lng is required', invalid_type_error: 'lng must be a number' })
        .min(-180, 'lng must be >= -180')
        .max(180,  'lng must be <= 180'),
}).passthrough(); // lenient about extra fields (spec §7)

module.exports = { locationSchema };

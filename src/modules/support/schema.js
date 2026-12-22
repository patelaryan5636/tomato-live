'use strict';

const { z } = require('zod');

const askSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().trim().min(1).max(2000),
}).strict();

module.exports = { askSchema };

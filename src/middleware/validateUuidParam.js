'use strict';

const { z } = require('zod');
const { createError } = require('./errorHandler');

const uuidSchema = z.string().uuid();

function validateUuidParam(req, res, next, value, name) {
  if (!uuidSchema.safeParse(value).success) {
    return next(createError(
      400,
      'VALIDATION_ERROR',
      'Request validation failed',
      [{ field: name, message: `${name} must be a valid UUID` }]
    ));
  }
  return next();
}

module.exports = validateUuidParam;

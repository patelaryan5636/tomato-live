'use strict';

/**
 * Centralised error handler.
 * Every error response has the shape:
 *   { "error": { "code": "...", "message": "...", "details": [] } }
 *
 * To throw a handled error from a route, use:
 *   const { createError } = require('../middleware/errorHandler');
 *   throw createError(404, 'ORDER_NOT_FOUND', 'Order not found');
 */

function createError(status, code, message, details = []) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.details = details;
  err.isOperational = true;
  return err;
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (err instanceof SyntaxError || err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: {
        code: 'MALFORMED_JSON',
        message: 'Malformed JSON request body',
        details: [],
      },
    });
  }

  // Zod validation errors come as ZodError
  if (err.name === 'ZodError') {
    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: err.errors.map((e) => ({
          field: e.path.join('.'),
          message: e.message,
        })),
      },
    });
  }

  if (err.isOperational) {
    return res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details || [],
      },
    });
  }

  // Unexpected error – log it but don't leak details
  console.error('Unhandled error:', err);
  return res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      details: [],
    },
  });
}

module.exports = { errorHandler, createError };

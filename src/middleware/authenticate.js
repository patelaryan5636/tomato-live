'use strict';

const { verifyToken } = require('../modules/auth/jwt');
const { createError } = require('./errorHandler');

/**
 * Verifies the Bearer JWT in the Authorization header.
 * On success, sets req.user = { id, role }.
 * Supports ?token= query param for SSE clients (Phase 5).
 */
function authenticate(req, _res, next) {
  try {
    let token;

    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    } else if (req.query.token) {
      token = req.query.token;
    }

    if (!token) {
      return next(createError(401, 'MISSING_TOKEN', 'Authorization token required'));
    }

    const payload = verifyToken(token);
    req.user = { id: payload.id, role: payload.role };
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return next(createError(401, 'TOKEN_EXPIRED', 'Token has expired'));
    }
    return next(createError(401, 'INVALID_TOKEN', 'Invalid authorization token'));
  }
}

/**
 * Returns middleware that allows only the specified roles.
 * Usage: router.get('/admin', authenticate, requireRole('admin'), handler)
 */
function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(createError(401, 'MISSING_TOKEN', 'Authorization token required'));
    }
    if (!roles.includes(req.user.role)) {
      return next(
        createError(
          403,
          'FORBIDDEN',
          `This action requires one of these roles: ${roles.join(', ')}`
        )
      );
    }
    next();
  };
}

/**
 * Middleware that allows the resource owner OR an admin.
 * Pass a function that extracts the owner ID from the request.
 *
 * Usage:
 *   requireOwnerOrAdmin((req) => req.params.id)
 *   requireOwnerOrAdmin((req) => req.order.customer_id)
 */
function requireOwnerOrAdmin(getOwnerId) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(createError(401, 'MISSING_TOKEN', 'Authorization token required'));
    }
    if (req.user.role === 'admin') return next();

    const ownerId = getOwnerId(req);
    if (req.user.id !== ownerId) {
      return next(createError(403, 'FORBIDDEN', 'You do not have access to this resource'));
    }
    next();
  };
}

module.exports = { authenticate, requireRole, requireOwnerOrAdmin };

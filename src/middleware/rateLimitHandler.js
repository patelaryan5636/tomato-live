'use strict';

function rateLimitHandler(req, res) {
  const resetTime = req.rateLimit && req.rateLimit.resetTime;
  const retryAfter = resetTime instanceof Date
    ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
    : 900;

  res.set('Retry-After', String(retryAfter));
  res.status(429).json({
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many requests, please try again later',
      details: [],
    },
  });
}

module.exports = rateLimitHandler;

'use strict';

const jwt = require('jsonwebtoken');
const env = require('../../config/env');

const DEFAULT_EXPIRY = '7d';
const EVAL_EXPIRY = '30d'; // eval tokens must outlast the contest window

function signToken(payload, options = {}) {
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: options.expiresIn || DEFAULT_EXPIRY,
    ...options,
  });
}

function signEvalToken(payload) {
  return signToken(payload, { expiresIn: EVAL_EXPIRY });
}

function verifyToken(token) {
  return jwt.verify(token, env.JWT_SECRET);
}

module.exports = { signToken, signEvalToken, verifyToken };

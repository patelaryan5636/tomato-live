'use strict';

const { z } = require('zod');

const registerSchema = z.object({
  email: z.string().email('Invalid email'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  role: z.enum(['customer', 'restaurant', 'rider'], {
    errorMap: () => ({ message: 'role must be customer, restaurant, or rider' }),
  }),
  name: z.string().min(1, 'Name is required').max(100),
  // Optional saved location for customers
  lat: z.number().optional(),
  lng: z.number().optional(),
  // Optional capacity for riders
  capacity: z.coerce.number().int().min(1).max(20).default(2).optional(),
});

const loginSchema = z.object({
  email: z.string().email('Invalid email'),
  password: z.string().min(1, 'Password is required'),
});

module.exports = { registerSchema, loginSchema };

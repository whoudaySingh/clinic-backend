/**
 * app.js
 * Express application entry point.
 * Sets up Supabase client, middleware, routes, and error handling.
 */

'use strict';

const express     = require('express');
const cors        = require('cors');
const helmet      = require('helmet');
const rateLimit   = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');

const routes = require('./routes/index');

// ---------------------------------------------------------------------------
// Supabase Client
// ---------------------------------------------------------------------------

const supabaseUrl  = process.env.SUPABASE_URL;
const supabaseKey  = process.env.SUPABASE_SERVICE_ROLE_KEY;   // server-side only

if (!supabaseUrl || !supabaseKey) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in environment');
}

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false },
});

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = express();

// Security
app.use(helmet());
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'],
  methods: ['GET','POST','PATCH','DELETE'],
}));

// Rate limiting — prevent slot-hammering / booking abuse
const bookingLimiter = rateLimit({
  windowMs: 60_000,     // 1 minute
  max:      10,         // max 10 booking attempts per IP per minute
  message:  { error: 'RATE_LIMIT_EXCEEDED' },
});

app.use('/api/appointments', bookingLimiter);

// Body parsing
app.use(express.json({ limit: '50kb' }));

// Inject Supabase client into every request
app.use((req, _res, next) => {
  req.supabase = supabase;
  next();
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.use('/api', routes);

// Health check
app.get('/health', (_req, res) => res.json({ status: 'ok', ts: new Date().toISOString() }));

// 404
app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('[UNHANDLED]', err);
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Clinic API listening on :${PORT}`));

module.exports = app;

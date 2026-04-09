/**
 * routes/index.js
 * Express router — all API endpoints for the clinic appointment system.
 */

'use strict';

const express = require('express');
const router  = express.Router();

const {
  getOpenSlots,
  bookSlot,
  confirmAppointment,
  cancelAppointment,
  getDoctorAgenda,
  registerDoctor,
  ServiceError,
} = require('../engines/booking-service');

// Middleware: attach supabase client (injected by app.js)
const withSupabase = (req, res, next) => {
  if (!req.supabase) return res.status(500).json({ error: 'Supabase not initialized' });
  next();
};

// ---------------------------------------------------------------------------
// Error handler helper
// ---------------------------------------------------------------------------
function handleError(res, err) {
  if (err instanceof ServiceError) {
    return res.status(err.httpStatus).json({ error: err.code, detail: err.detail });
  }
  console.error('[API ERROR]', err);
  return res.status(500).json({ error: 'INTERNAL_ERROR' });
}

// ===========================================================================
// CLINIC ROUTES
// ===========================================================================

/**
 * GET /clinics
 * List all active clinics (for patient clinic-picker UI).
 */
router.get('/clinics', withSupabase, async (req, res) => {
  try {
    const { data, error } = await req.supabase
      .from('clinics')
      .select('id, name, location, account_no, phone')
      .eq('is_active', true)
      .order('name');

    if (error) throw new ServiceError('DB_ERROR', 500, error.message);
    res.json({ clinics: data });
  } catch (err) { handleError(res, err); }
});

/**
 * GET /clinics/:accountNo
 * Fetch a clinic by its account number (patient enters CLN-XXXX-XXXX).
 */
router.get('/clinics/:accountNo', withSupabase, async (req, res) => {
  try {
    const { data, error } = await req.supabase
      .from('clinics')
      .select('id, name, location, account_no, phone, timezone')
      .eq('account_no', req.params.accountNo.toUpperCase())
      .eq('is_active', true)
      .single();

    if (error || !data) return res.status(404).json({ error: 'CLINIC_NOT_FOUND' });
    res.json({ clinic: data });
  } catch (err) { handleError(res, err); }
});

/**
 * POST /clinics
 * Register a new clinic (admin only — requires service role key).
 * Body: { name, location, phone, email, timezone }
 */
router.post('/clinics', withSupabase, async (req, res) => {
  try {
    const { name, location, phone, email, timezone = 'UTC' } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });

    const { data, error } = await req.supabase
      .from('clinics')
      .insert({ name: name.trim(), location, phone, email, timezone })
      .select()
      .single();

    if (error) throw new ServiceError('DB_ERROR', 500, error.message);
    res.status(201).json({ clinic: data });
  } catch (err) { handleError(res, err); }
});

// ===========================================================================
// DOCTOR ROUTES
// ===========================================================================

/**
 * GET /clinics/:clinicId/doctors
 * List all doctors for a given clinic.
 */
router.get('/clinics/:clinicId/doctors', withSupabase, async (req, res) => {
  try {
    const { data, error } = await req.supabase
      .from('doctors')
      .select('id, name, specialization, doctor_code, slot_duration, buffer_minutes')
      .eq('clinic_id', req.params.clinicId)
      .eq('is_active', true)
      .order('name');

    if (error) throw new ServiceError('DB_ERROR', 500, error.message);
    res.json({ doctors: data });
  } catch (err) { handleError(res, err); }
});

/**
 * POST /clinics/:clinicId/doctors
 * Register a new doctor under a clinic.
 * Body: { name, specialization, slotDuration?, bufferMinutes? }
 */
router.post('/clinics/:clinicId/doctors', withSupabase, async (req, res) => {
  try {
    const doctor = await registerDoctor(req.supabase, {
      clinicId:      req.params.clinicId,
      name:          req.body.name,
      specialization: req.body.specialization,
      slotDuration:  req.body.slotDuration,
      bufferMinutes: req.body.bufferMinutes,
    });
    res.status(201).json({ doctor });
  } catch (err) { handleError(res, err); }
});

/**
 * DELETE /doctors/:doctorId
 * Soft-delete a doctor (sets is_active = false).
 */
router.delete('/doctors/:doctorId', withSupabase, async (req, res) => {
  try {
    const { error } = await req.supabase
      .from('doctors')
      .update({ is_active: false })
      .eq('id', req.params.doctorId);

    if (error) throw new ServiceError('DB_ERROR', 500, error.message);
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

// ===========================================================================
// AVAILABILITY ROUTES
// ===========================================================================

/**
 * GET /doctors/:doctorId/slots?date=YYYY-MM-DD
 * Get open slots for a doctor on a given date (patient-facing).
 * Confirmed slots are returned as 'booked' (identity hidden).
 */
router.get('/doctors/:doctorId/slots', withSupabase, async (req, res) => {
  try {
    const { date } = req.query;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date query param required (YYYY-MM-DD)' });
    }

    const slots = await getOpenSlots(req.supabase, {
      doctorId: req.params.doctorId,
      date,
    });

    res.json({ date, doctorId: req.params.doctorId, slots });
  } catch (err) { handleError(res, err); }
});

/**
 * POST /doctors/:doctorId/availability
 * Set a doctor's weekly availability.
 * Body: { dayOfWeek: 0-6, startTime: "HH:MM", endTime: "HH:MM" }
 */
router.post('/doctors/:doctorId/availability', withSupabase, async (req, res) => {
  try {
    const { dayOfWeek, startTime, endTime } = req.body;
    if (dayOfWeek === undefined || !startTime || !endTime) {
      return res.status(400).json({ error: 'dayOfWeek, startTime, endTime required' });
    }

    const { data, error } = await req.supabase
      .from('availability')
      .insert({
        doctor_id:   req.params.doctorId,
        day_of_week: dayOfWeek,
        start_time:  startTime,
        end_time:    endTime,
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23P01') {  // exclusion violation (overlap)
        return res.status(409).json({ error: 'AVAILABILITY_OVERLAP' });
      }
      throw new ServiceError('DB_ERROR', 500, error.message);
    }
    res.status(201).json({ availability: data });
  } catch (err) { handleError(res, err); }
});

// ===========================================================================
// APPOINTMENT ROUTES
// ===========================================================================

/**
 * POST /appointments
 * Patient books a slot (creates a 'pending' appointment).
 * Body: { doctorId, date, timeSlot, patientName, patientPhone?, patientEmail? }
 */
router.post('/appointments', withSupabase, async (req, res) => {
  try {
    const { doctorId, date, timeSlot, patientName, patientPhone, patientEmail } = req.body;

    const result = await bookSlot(req.supabase, {
      doctorId, date, timeSlot, patientName, patientPhone, patientEmail,
    });

    if (!result.success) {
      const statusMap = {
        SLOT_CONFIRMED:        409,
        SLOT_LOCKED:           409,
        BUFFER_CONFLICT:       409,
        SLOT_RACE_CONDITION:   409,
        SLOT_OUTSIDE_AVAILABILITY: 422,
      };
      return res.status(statusMap[result.reason] || 409).json({
        error:  result.reason,
        detail: result.conflictsWith ? `Conflicts with slot at ${result.conflictsWith}` : undefined,
      });
    }

    res.status(201).json({ appointment: result.appointment });
  } catch (err) { handleError(res, err); }
});

/**
 * PATCH /appointments/:id/confirm
 * Doctor confirms a pending appointment → hard-blocks the slot.
 * Body: { doctorId }
 */
router.patch('/appointments/:id/confirm', withSupabase, async (req, res) => {
  try {
    const result = await confirmAppointment(req.supabase, {
      appointmentId: req.params.id,
      doctorId:      req.body.doctorId,
    });

    if (!result.success) {
      return res.status(409).json({ error: result.reason });
    }

    res.json({ appointment: result.appointment });
  } catch (err) { handleError(res, err); }
});

/**
 * PATCH /appointments/:id/cancel
 * Cancel an appointment.
 * Body: { cancelledBy: 'patient'|'doctor'|'admin' }
 */
router.patch('/appointments/:id/cancel', withSupabase, async (req, res) => {
  try {
    const result = await cancelAppointment(req.supabase, {
      appointmentId: req.params.id,
      cancelledBy:   req.body.cancelledBy || 'patient',
    });

    if (!result.success) {
      return res.status(403).json({ error: result.reason });
    }

    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

/**
 * GET /doctors/:doctorId/agenda?date=YYYY-MM-DD
 * Doctor's daily agenda (all appointments for that date).
 */
router.get('/doctors/:doctorId/agenda', withSupabase, async (req, res) => {
  try {
    const { date } = req.query;
    if (!date) return res.status(400).json({ error: 'date query param required' });

    const agenda = await getDoctorAgenda(req.supabase, {
      doctorId: req.params.doctorId,
      date,
    });

    res.json({ date, doctorId: req.params.doctorId, agenda });
  } catch (err) { handleError(res, err); }
});

/**
 * GET /clinics/:clinicId/analytics
 * Clinic-wide analytics: bookings by doctor, status breakdown, period summary.
 * Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD
 */
router.get('/clinics/:clinicId/analytics', withSupabase, async (req, res) => {
  try {
    const { from, to } = req.query;
    const dateFilter = from && to
      ? { from, to }
      : { from: new Date(Date.now() - 30 * 86400000).toISOString().split('T')[0],
          to:   new Date().toISOString().split('T')[0] };

    const { data, error } = await req.supabase
      .from('appointments')
      .select(`
        status,
        date,
        doctors ( id, name, specialization, clinic_id )
      `)
      .gte('date', dateFilter.from)
      .lte('date', dateFilter.to)
      .eq('doctors.clinic_id', req.params.clinicId);

    if (error) throw new ServiceError('DB_ERROR', 500, error.message);

    // Aggregate server-side
    const byStatus    = {};
    const byDoctor    = {};
    const bySpecialty = {};

    (data || []).forEach(appt => {
      if (!appt.doctors) return;   // filtered out by RLS or not matching clinic

      byStatus[appt.status]              = (byStatus[appt.status] || 0) + 1;
      byDoctor[appt.doctors.name]        = (byDoctor[appt.doctors.name] || 0) + 1;
      bySpecialty[appt.doctors.specialization] = (bySpecialty[appt.doctors.specialization] || 0) + 1;
    });

    res.json({
      period:      dateFilter,
      total:       data?.length ?? 0,
      byStatus,
      byDoctor,
      bySpecialty,
    });
  } catch (err) { handleError(res, err); }
});

module.exports = router;

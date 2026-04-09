/**
 * booking-service.js
 * Orchestrates all appointment operations: slot fetch, booking, confirmation.
 * Consumes the availability engine and talks to Supabase.
 */

'use strict';

const {
  generateSlots,
  classifySlots,
  getDayOfWeek,
  validateBuffer,
  isWithinLockWindow,
} = require('../engines/availability-engine');

// ---------------------------------------------------------------------------
// getOpenSlots
// ---------------------------------------------------------------------------

/**
 * Returns the full slot grid for a doctor on a given date, with each slot
 * classified as available | pending | confirmed | buffer.
 *
 * Flow:
 *  1. Load doctor (slot_duration, buffer_minutes)
 *  2. Load availability window for that day-of-week
 *  3. Generate theoretical slots
 *  4. Load existing appointments for that date
 *  5. Classify each slot
 *
 * @param {SupabaseClient} supabase
 * @param {object} params
 * @param {string} params.doctorId
 * @param {string} params.date       — "YYYY-MM-DD"
 * @returns {Promise<Array>}         — [{ time, state }]
 */
async function getOpenSlots(supabase, { doctorId, date }) {
  // 1. Doctor metadata
  const { data: doctor, error: docErr } = await supabase
    .from('doctors')
    .select('id, slot_duration, buffer_minutes')
    .eq('id', doctorId)
    .eq('is_active', true)
    .single();

  if (docErr || !doctor) throw new ServiceError('DOCTOR_NOT_FOUND', 404);

  // 2. Availability window for this day
  const dayOfWeek = getDayOfWeek(date);

  const { data: avail, error: availErr } = await supabase
    .from('availability')
    .select('start_time, end_time')
    .eq('doctor_id', doctorId)
    .eq('day_of_week', dayOfWeek)
    .eq('is_active', true)
    .limit(1)
    .maybeSingle();

  if (availErr) throw new ServiceError('DB_ERROR', 500, availErr.message);
  if (!avail)   return [];   // doctor not available this day

  // 3. Generate theoretical slot list
  const allSlots = generateSlots(avail.start_time, avail.end_time, doctor.slot_duration);

  // 4. Existing appointments
  const { data: existing, error: apptErr } = await supabase
    .from('appointments')
    .select('time_slot, status, locked_at')
    .eq('doctor_id', doctorId)
    .eq('date', date)
    .neq('status', 'cancelled');

  if (apptErr) throw new ServiceError('DB_ERROR', 500, apptErr.message);

  // 5. Classify — hide 'confirmed' slots from patient view (hard-blocked)
  const classified = classifySlots(
    allSlots,
    existing || [],
    doctor.slot_duration,
    doctor.buffer_minutes
  );

  // For the patient-facing API, map 'confirmed' → 'booked' so they can't see
  // whose appointment it is, just that it's taken.
  return classified.map(s => ({
    time:  s.time,
    state: s.state === 'confirmed' ? 'booked' : s.state,
  }));
}

// ---------------------------------------------------------------------------
// bookSlot
// ---------------------------------------------------------------------------

/**
 * Books a slot with optimistic locking.
 *
 * Locking strategy (3 layers):
 *  L1 — Application: check locked_at timestamp (30s window)
 *  L2 — Application: validateBuffer() before insert
 *  L3 — Database:    unique partial index on (doctor_id, date, time_slot)
 *                    WHERE status = 'pending' | 'confirmed'
 *                    + trigger_enforce_buffer() DB trigger
 *
 * @param {SupabaseClient} supabase
 * @param {object} params
 * @param {string} params.doctorId
 * @param {string} params.date
 * @param {string} params.timeSlot    — "HH:MM"
 * @param {string} params.patientName
 * @param {string} [params.patientPhone]
 * @param {string} [params.patientEmail]
 * @returns {Promise<{ success: boolean, appointment?: object, reason?: string }>}
 */
async function bookSlot(supabase, { doctorId, date, timeSlot, patientName, patientPhone, patientEmail }) {
  // Validate inputs
  if (!doctorId || !date || !timeSlot || !patientName?.trim()) {
    throw new ServiceError('INVALID_INPUT', 400, 'doctorId, date, timeSlot, patientName are required');
  }

  // Fetch doctor (need slot_duration and buffer for validation)
  const { data: doctor } = await supabase
    .from('doctors')
    .select('slot_duration, buffer_minutes, is_active')
    .eq('id', doctorId)
    .single();

  if (!doctor?.is_active) throw new ServiceError('DOCTOR_NOT_FOUND', 404);

  // L1: Check for concurrent lock on this exact slot
  const { data: existing } = await supabase
    .from('appointments')
    .select('id, status, locked_at')
    .eq('doctor_id', doctorId)
    .eq('date', date)
    .eq('time_slot', timeSlot)
    .in('status', ['pending', 'confirmed'])
    .maybeSingle();

  if (existing) {
    // Already confirmed — hard-blocked
    if (existing.status === 'confirmed') {
      return { success: false, reason: 'SLOT_CONFIRMED' };
    }
    // Pending within the lock window — another user is mid-booking
    if (isWithinLockWindow(existing)) {
      return { success: false, reason: 'SLOT_LOCKED' };
    }
    // Pending but lock expired — stale, allow override (the insert will replace it)
    // The unique index prevents true duplicates; the old pending row stays as-is.
    // In production you'd run a cron to expire stale pending rows.
  }

  // L2: Application-level buffer validation
  const { data: dayAppts } = await supabase
    .from('appointments')
    .select('time_slot, status')
    .eq('doctor_id', doctorId)
    .eq('date', date)
    .neq('status', 'cancelled');

  const bufferCheck = validateBuffer(
    timeSlot,
    dayAppts || [],
    doctor.slot_duration,
    doctor.buffer_minutes
  );

  if (!bufferCheck.valid) {
    return { success: false, reason: 'BUFFER_CONFLICT', conflictsWith: bufferCheck.conflictsWith };
  }

  // L3: Insert — DB unique index + triggers are the final safety net
  const { data: appt, error } = await supabase
    .from('appointments')
    .insert({
      doctor_id:     doctorId,
      date,
      time_slot:     timeSlot,
      patient_name:  patientName.trim(),
      patient_phone: patientPhone  || null,
      patient_email: patientEmail  || null,
      status:        'pending',
      locked_at:     new Date().toISOString(),
    })
    .select()
    .single();

  if (error) {
    // Unique violation — someone beat us to it between L1 check and insert
    if (error.code === '23505') {
      return { success: false, reason: 'SLOT_RACE_CONDITION' };
    }
    // Buffer trigger violation from DB layer
    if (error.message?.includes('BUFFER_CONFLICT')) {
      return { success: false, reason: 'BUFFER_CONFLICT' };
    }
    // Availability trigger violation
    if (error.message?.includes('SLOT_OUTSIDE_AVAILABILITY')) {
      return { success: false, reason: 'SLOT_OUTSIDE_AVAILABILITY' };
    }
    throw new ServiceError('DB_ERROR', 500, error.message);
  }

  return { success: true, appointment: appt };
}

// ---------------------------------------------------------------------------
// confirmAppointment
// ---------------------------------------------------------------------------

/**
 * Doctor confirms a pending appointment → hard-blocks the slot.
 * Uses the confirm_appointment_safe() stored procedure for atomic row-locking.
 *
 * @param {SupabaseClient} supabase
 * @param {object} params
 * @param {string} params.appointmentId
 * @param {string} params.doctorId
 * @returns {Promise<{ success: boolean, appointment?: object, reason?: string }>}
 */
async function confirmAppointment(supabase, { appointmentId, doctorId }) {
  const { data, error } = await supabase.rpc('confirm_appointment_safe', {
    p_appointment_id: appointmentId,
    p_doctor_id:      doctorId,
  });

  if (error) {
    if (error.message?.includes('APPOINTMENT_NOT_FOUND_OR_NOT_PENDING')) {
      return { success: false, reason: 'NOT_FOUND_OR_NOT_PENDING' };
    }
    if (error.message?.includes('CONCURRENT_CONFIRM')) {
      return { success: false, reason: 'CONCURRENT_CONFIRM' };
    }
    throw new ServiceError('DB_ERROR', 500, error.message);
  }

  return { success: true, appointment: data };
}

// ---------------------------------------------------------------------------
// cancelAppointment
// ---------------------------------------------------------------------------

/**
 * Cancels an appointment (patient or doctor).
 * Confirmed appointments can only be cancelled by the doctor (actioned_by check).
 *
 * @param {SupabaseClient} supabase
 * @param {object} params
 * @param {string} params.appointmentId
 * @param {string} params.cancelledBy   — 'patient' | 'doctor' | 'admin'
 * @returns {Promise<{ success: boolean }>}
 */
async function cancelAppointment(supabase, { appointmentId, cancelledBy = 'patient' }) {
  const { data: appt } = await supabase
    .from('appointments')
    .select('status')
    .eq('id', appointmentId)
    .single();

  if (!appt) throw new ServiceError('APPOINTMENT_NOT_FOUND', 404);

  // Patients cannot cancel already-confirmed appointments directly
  if (appt.status === 'confirmed' && cancelledBy === 'patient') {
    return { success: false, reason: 'CANNOT_CANCEL_CONFIRMED_AS_PATIENT' };
  }

  const { error } = await supabase
    .from('appointments')
    .update({ status: 'cancelled', actioned_by: cancelledBy, actioned_at: new Date().toISOString() })
    .eq('id', appointmentId)
    .in('status', ['pending', 'confirmed']);

  if (error) throw new ServiceError('DB_ERROR', 500, error.message);

  return { success: true };
}

// ---------------------------------------------------------------------------
// getDoctorAgenda
// ---------------------------------------------------------------------------

/**
 * Fetches the doctor's full agenda for a given date, ordered by time.
 * Includes confirmed, pending, and cancelled entries.
 *
 * @param {SupabaseClient} supabase
 * @param {object} params
 * @param {string} params.doctorId
 * @param {string} params.date
 * @returns {Promise<Array>}
 */
async function getDoctorAgenda(supabase, { doctorId, date }) {
  const { data, error } = await supabase
    .from('appointments')
    .select('id, patient_name, patient_phone, time_slot, end_time, status, notes, created_at')
    .eq('doctor_id', doctorId)
    .eq('date', date)
    .order('time_slot', { ascending: true });

  if (error) throw new ServiceError('DB_ERROR', 500, error.message);
  return data || [];
}

// ---------------------------------------------------------------------------
// registerDoctor (Admin)
// ---------------------------------------------------------------------------

/**
 * Registers a new doctor under a clinic, generating a unique doctor_code.
 * Enforces: clinic must exist, doctor_code must be unique globally.
 *
 * @param {SupabaseClient} supabase
 * @param {object} params
 * @param {string} params.clinicId
 * @param {string} params.name
 * @param {string} params.specialization
 * @param {number} [params.slotDuration]
 * @param {number} [params.bufferMinutes]
 * @returns {Promise<object>} — created doctor row
 */
async function registerDoctor(supabase, { clinicId, name, specialization, slotDuration = 30, bufferMinutes = 5 }) {
  if (!clinicId || !name?.trim() || !specialization?.trim()) {
    throw new ServiceError('INVALID_INPUT', 400, 'clinicId, name, specialization are required');
  }

  // Verify clinic exists
  const { data: clinic } = await supabase
    .from('clinics')
    .select('id, seq_no')
    .eq('id', clinicId)
    .eq('is_active', true)
    .single();

  if (!clinic) throw new ServiceError('CLINIC_NOT_FOUND', 404);

  // Generate unique doctor_code: DOC-{ABBREV4}-{SEQ3}
  const abbrev   = name.trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4).padEnd(4, 'X');
  const { count } = await supabase.from('doctors').select('*', { count: 'exact', head: true });
  const seq      = String((count || 0) + 1).padStart(3, '0');
  const code     = `DOC-${abbrev}-${seq}`;

  // Guard: ensure unique (unlikely to collide, but check)
  const { data: codeCheck } = await supabase
    .from('doctors').select('id').eq('doctor_code', code).maybeSingle();

  if (codeCheck) {
    throw new ServiceError('CODE_COLLISION', 409, `Generated code ${code} already exists. Retry.`);
  }

  const { data, error } = await supabase
    .from('doctors')
    .insert({
      clinic_id:      clinicId,
      name:           name.trim(),
      specialization: specialization.trim(),
      doctor_code:    code,
      slot_duration:  slotDuration,
      buffer_minutes: bufferMinutes,
    })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') throw new ServiceError('CODE_DUPLICATE', 409);
    throw new ServiceError('DB_ERROR', 500, error.message);
  }

  return data;
}

// ---------------------------------------------------------------------------
// ServiceError
// ---------------------------------------------------------------------------

class ServiceError extends Error {
  constructor(code, httpStatus = 500, detail = '') {
    super(code);
    this.code       = code;
    this.httpStatus = httpStatus;
    this.detail     = detail;
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  getOpenSlots,
  bookSlot,
  confirmAppointment,
  cancelAppointment,
  getDoctorAgenda,
  registerDoctor,
  ServiceError,
};

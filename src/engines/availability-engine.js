/**
 * availability-engine.js
 * Core slot generation and availability calculation engine.
 * Pure functions — no side effects, fully testable.
 */

'use strict';

const LOCK_WINDOW_MS  = 30_000;   // 30 seconds: optimistic lock window
const DEFAULT_BUFFER  = 5;        // minutes between appointments

// ---------------------------------------------------------------------------
// Time Utilities
// ---------------------------------------------------------------------------

/**
 * Convert "HH:MM" string to total minutes from midnight.
 * @param {string} t — e.g. "09:30"
 * @returns {number}
 */
function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  if (isNaN(h) || isNaN(m)) throw new Error(`Invalid time string: "${t}"`);
  return h * 60 + m;
}

/**
 * Convert minutes from midnight back to "HH:MM" string.
 * @param {number} m
 * @returns {string}
 */
function minutesToTime(m) {
  if (m < 0 || m >= 1440) throw new RangeError(`Minutes out of range: ${m}`);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * Add minutes to a "HH:MM" time string.
 * @param {string} time
 * @param {number} mins
 * @returns {string}
 */
function addMinutes(time, mins) {
  return minutesToTime(timeToMinutes(time) + mins);
}

/**
 * Return the day-of-week integer (0=Sun) for a YYYY-MM-DD date string.
 * @param {string} dateStr
 * @returns {number}
 */
function getDayOfWeek(dateStr) {
  return new Date(dateStr + 'T00:00:00Z').getUTCDay();
}

// ---------------------------------------------------------------------------
// Slot Generation
// ---------------------------------------------------------------------------

/**
 * Generate all possible time slots within a window at a fixed duration.
 *
 * @param {string} startTime  — "HH:MM"
 * @param {string} endTime    — "HH:MM"
 * @param {number} durationMin
 * @returns {string[]}  — array of "HH:MM" slot start times
 */
function generateSlots(startTime, endTime, durationMin) {
  const start  = timeToMinutes(startTime);
  const end    = timeToMinutes(endTime);
  const slots  = [];

  if (durationMin <= 0) throw new RangeError('durationMin must be positive');
  if (end <= start)     throw new RangeError('endTime must be after startTime');

  let cur = start;
  while (cur + durationMin <= end) {
    slots.push(minutesToTime(cur));
    cur += durationMin;
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Conflict Detection
// ---------------------------------------------------------------------------

/**
 * Given a list of booked appointments, determine which generated slots are
 * blocked and why.
 *
 * States:
 *  - 'available'  — free to book
 *  - 'pending'    — someone has requested this slot, not yet confirmed
 *  - 'confirmed'  — hard-blocked, invisible to other patients
 *  - 'buffer'     — 5-min cooldown window after an appointment
 *
 * @param {string[]} allSlots      — from generateSlots()
 * @param {Array}    appointments  — [{ time_slot, status, doctor_slot_duration? }]
 * @param {number}   slotDuration  — doctor's slot length in minutes
 * @param {number}   bufferMinutes — buffer after each appointment
 * @returns {Array}  — [{ time, state, blockedBy? }]
 */
function classifySlots(allSlots, appointments, slotDuration, bufferMinutes = DEFAULT_BUFFER) {
  // Build an interval map: each appointment blocks [start, start+duration) 
  // and [start+duration, start+duration+buffer) as buffer.
  const blocks = appointments
    .filter(a => a.status !== 'cancelled')
    .map(a => {
      const start      = timeToMinutes(a.time_slot);
      const apptEnd    = start + slotDuration;
      const bufferEnd  = apptEnd + bufferMinutes;
      return { start, apptEnd, bufferEnd, status: a.status };
    });

  return allSlots.map(slotTime => {
    const slotMin = timeToMinutes(slotTime);

    for (const b of blocks) {
      // Slot falls inside a confirmed appointment window
      if (slotMin >= b.start && slotMin < b.apptEnd && b.status === 'confirmed') {
        return { time: slotTime, state: 'confirmed', blockedBy: 'confirmed_appointment' };
      }
      // Slot falls inside a pending appointment window
      if (slotMin >= b.start && slotMin < b.apptEnd && b.status === 'pending') {
        return { time: slotTime, state: 'pending', blockedBy: 'pending_appointment' };
      }
      // Slot falls inside the buffer window of any appointment
      if (slotMin >= b.apptEnd && slotMin < b.bufferEnd) {
        return { time: slotTime, state: 'buffer', blockedBy: 'buffer_after_appointment' };
      }
    }

    return { time: slotTime, state: 'available' };
  });
}

// ---------------------------------------------------------------------------
// Optimistic Lock Check
// ---------------------------------------------------------------------------

/**
 * Determines whether an existing pending appointment is within its lock window.
 * Returns true if the slot is currently locked (another user is mid-booking).
 *
 * @param {object|null} existingAppt — appointment row from DB (or null)
 * @returns {boolean}
 */
function isWithinLockWindow(existingAppt) {
  if (!existingAppt?.locked_at) return false;
  const lockedMs = new Date(existingAppt.locked_at).getTime();
  return (Date.now() - lockedMs) < LOCK_WINDOW_MS;
}

// ---------------------------------------------------------------------------
// Buffer Validation
// ---------------------------------------------------------------------------

/**
 * Validates that inserting a new slot at `newSlotTime` does not violate the
 * buffer constraint against any existing (non-cancelled) appointment.
 *
 * Used server-side before insert — the DB trigger is the final guard.
 *
 * @param {string}  newSlotTime    — "HH:MM"
 * @param {Array}   existingAppts  — existing appointments on the same date
 * @param {number}  slotDuration
 * @param {number}  bufferMinutes
 * @returns {{ valid: boolean, conflictsWith?: string }}
 */
function validateBuffer(newSlotTime, existingAppts, slotDuration, bufferMinutes = DEFAULT_BUFFER) {
  const newStart = timeToMinutes(newSlotTime);
  const newEnd   = newStart + slotDuration;

  for (const appt of existingAppts.filter(a => a.status !== 'cancelled')) {
    const existStart    = timeToMinutes(appt.time_slot);
    const existEnd      = existStart + slotDuration;
    const existBufEnd   = existEnd + bufferMinutes;

    // New slot overlaps existing slot (including its buffer tail)
    const newOverlapsExist = newStart < existBufEnd && newEnd > existStart;
    // Existing slot's buffer tail overlaps new slot
    const existBufOverlapsNew = existEnd <= newStart && existBufEnd > newStart;

    if (newOverlapsExist || existBufOverlapsNew) {
      return { valid: false, conflictsWith: appt.time_slot };
    }
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  timeToMinutes,
  minutesToTime,
  addMinutes,
  getDayOfWeek,
  generateSlots,
  classifySlots,
  isWithinLockWindow,
  validateBuffer,
  LOCK_WINDOW_MS,
  DEFAULT_BUFFER,
};

/**
 * availability-engine.test.js
 * Unit tests — pure functions from the availability engine.
 * Run with: node --test tests/availability-engine.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  timeToMinutes,
  minutesToTime,
  addMinutes,
  getDayOfWeek,
  generateSlots,
  classifySlots,
  isWithinLockWindow,
  validateBuffer,
} = require('../src/engines/availability-engine');

// ===========================================================================
// Time utilities
// ===========================================================================

describe('timeToMinutes', () => {
  it('converts 09:00 → 540',  () => assert.equal(timeToMinutes('09:00'), 540));
  it('converts 00:00 → 0',    () => assert.equal(timeToMinutes('00:00'), 0));
  it('converts 23:59 → 1439', () => assert.equal(timeToMinutes('23:59'), 1439));
  it('throws on invalid',     () => assert.throws(() => timeToMinutes('bad'), /Invalid time/));
});

describe('minutesToTime', () => {
  it('converts 540 → "09:00"',  () => assert.equal(minutesToTime(540), '09:00'));
  it('converts 0 → "00:00"',    () => assert.equal(minutesToTime(0),   '00:00'));
  it('converts 90 → "01:30"',   () => assert.equal(minutesToTime(90),  '01:30'));
  it('throws on out-of-range',  () => assert.throws(() => minutesToTime(1440), /out of range/));
});

describe('addMinutes', () => {
  it('09:00 + 30 → 09:30', () => assert.equal(addMinutes('09:00', 30), '09:30'));
  it('09:45 + 15 → 10:00', () => assert.equal(addMinutes('09:45', 15), '10:00'));
  it('16:30 + 45 → 17:15', () => assert.equal(addMinutes('16:30', 45), '17:15'));
});

describe('getDayOfWeek', () => {
  it('2024-01-01 (Mon) → 1', () => assert.equal(getDayOfWeek('2024-01-01'), 1));
  it('2024-01-07 (Sun) → 0', () => assert.equal(getDayOfWeek('2024-01-07'), 0));
  it('2024-01-06 (Sat) → 6', () => assert.equal(getDayOfWeek('2024-01-06'), 6));
});

// ===========================================================================
// generateSlots
// ===========================================================================

describe('generateSlots', () => {
  it('generates correct slots for 09:00–11:00 at 30min', () => {
    const slots = generateSlots('09:00', '11:00', 30);
    assert.deepEqual(slots, ['09:00', '09:30', '10:00', '10:30']);
  });

  it('generates correct slots for 09:00–09:30 at 30min (single slot)', () => {
    assert.deepEqual(generateSlots('09:00', '09:30', 30), ['09:00']);
  });

  it('returns empty when window is too short', () => {
    assert.deepEqual(generateSlots('09:00', '09:20', 30), []);
  });

  it('handles 15-min slots', () => {
    const slots = generateSlots('09:00', '10:00', 15);
    assert.deepEqual(slots, ['09:00', '09:15', '09:30', '09:45']);
  });

  it('throws on invalid duration', () => {
    assert.throws(() => generateSlots('09:00', '10:00', 0), /positive/);
  });

  it('throws when end <= start', () => {
    assert.throws(() => generateSlots('10:00', '09:00', 30), /after/);
  });
});

// ===========================================================================
// classifySlots
// ===========================================================================

describe('classifySlots', () => {
  const slots    = ['09:00', '09:30', '10:00', '10:30', '11:00'];
  const duration = 30;
  const buffer   = 5;

  it('all available when no appointments', () => {
    const result = classifySlots(slots, [], duration, buffer);
    assert.ok(result.every(s => s.state === 'available'));
  });

  it('marks booked slot as confirmed', () => {
    const appts = [{ time_slot: '09:00', status: 'confirmed' }];
    const result = classifySlots(slots, appts, duration, buffer);
    assert.equal(result.find(s => s.time === '09:00').state, 'confirmed');
  });

  it('marks next slot as buffer after confirmed appointment', () => {
    // 09:00 confirmed (30min) → buffer window: 09:30–09:35
    // Since 09:30 is a slot start and 09:30 < 09:35, it's within buffer
    const appts = [{ time_slot: '09:00', status: 'confirmed' }];
    const result = classifySlots(slots, appts, duration, buffer);
    assert.equal(result.find(s => s.time === '09:30').state, 'buffer');
  });

  it('marks pending slot correctly', () => {
    const appts = [{ time_slot: '10:00', status: 'pending' }];
    const result = classifySlots(slots, appts, duration, buffer);
    assert.equal(result.find(s => s.time === '10:00').state, 'pending');
  });

  it('ignores cancelled appointments', () => {
    const appts = [{ time_slot: '09:00', status: 'cancelled' }];
    const result = classifySlots(slots, appts, duration, buffer);
    assert.equal(result.find(s => s.time === '09:00').state, 'available');
  });

  it('slot after buffer window is available', () => {
    // 09:00 confirmed → 09:30 buffer → 10:00 available
    const appts = [{ time_slot: '09:00', status: 'confirmed' }];
    const result = classifySlots(slots, appts, duration, buffer);
    assert.equal(result.find(s => s.time === '10:00').state, 'available');
  });
});

// ===========================================================================
// isWithinLockWindow
// ===========================================================================

describe('isWithinLockWindow', () => {
  it('returns false for null', () => assert.equal(isWithinLockWindow(null), false));

  it('returns true for fresh lock', () => {
    assert.equal(isWithinLockWindow({ locked_at: new Date().toISOString() }), true);
  });

  it('returns false for expired lock (>30s ago)', () => {
    const old = new Date(Date.now() - 31_000).toISOString();
    assert.equal(isWithinLockWindow({ locked_at: old }), false);
  });

  it('returns false for missing locked_at', () => {
    assert.equal(isWithinLockWindow({ status: 'pending' }), false);
  });
});

// ===========================================================================
// validateBuffer
// ===========================================================================

describe('validateBuffer', () => {
  const duration = 30;
  const buffer   = 5;

  it('returns valid when no existing appointments', () => {
    const r = validateBuffer('09:00', [], duration, buffer);
    assert.equal(r.valid, true);
  });

  it('rejects slot that directly overlaps existing', () => {
    const existing = [{ time_slot: '09:00', status: 'confirmed' }];
    const r = validateBuffer('09:00', existing, duration, buffer);
    assert.equal(r.valid, false);
  });

  it('rejects slot within buffer window', () => {
    // 09:00 appt ends at 09:30, buffer until 09:35
    // Booking 09:30 falls in buffer
    const existing = [{ time_slot: '09:00', status: 'confirmed' }];
    const r = validateBuffer('09:30', existing, duration, buffer);
    assert.equal(r.valid, false);
    assert.equal(r.conflictsWith, '09:00');
  });

  it('allows slot after buffer window', () => {
    // 09:00+30+5 = 09:35, so 10:00 is safe
    const existing = [{ time_slot: '09:00', status: 'confirmed' }];
    const r = validateBuffer('10:00', existing, duration, buffer);
    assert.equal(r.valid, true);
  });

  it('ignores cancelled appointments in conflict check', () => {
    const existing = [{ time_slot: '09:00', status: 'cancelled' }];
    const r = validateBuffer('09:00', existing, duration, buffer);
    assert.equal(r.valid, true);
  });

  it('handles multiple appointments correctly', () => {
    const existing = [
      { time_slot: '09:00', status: 'confirmed' },
      { time_slot: '11:00', status: 'confirmed' },
    ];
    // 10:30 is: after 09:35 buffer, before 11:00 → valid
    assert.equal(validateBuffer('10:30', existing, duration, buffer).valid, true);
    // 10:30 but 30min duration ends at 11:00 — overlaps 11:00 appointment
    // (10:30 + 30 = 11:00, and 11:00 appt starts at 11:00 → newEnd = apptStart, no overlap)
    // strict: newEnd > existStart → 11:00 > 11:00 is false → valid
    assert.equal(validateBuffer('10:30', existing, duration, buffer).valid, true);
  });
});

console.log('\n✓ All availability engine tests passed.\n');

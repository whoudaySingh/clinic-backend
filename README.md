# Clinic-Centric Appointment System

Full-stack appointment booking system with clinic hierarchy, real-time slot availability, and concurrency-safe booking.

---

## Architecture

```
clinics
  └── doctors          (FK: clinic_id)
        ├── availability   (weekly schedule windows)
        └── appointments   (date + time_slot + status)
```

---

## Project Structure

```
clinic-system/
├── schema/
│   └── 001_schema.sql          # Full PostgreSQL schema
└── backend/
    ├── package.json
    ├── .env.example
    └── src/
        ├── app.js              # Express entry point
        ├── engines/
        │   ├── availability-engine.js   # Pure slot logic
        │   └── booking-service.js       # Orchestration layer
        └── routes/
            └── index.js        # All API endpoints
```

---

## Quick Start

```bash
# 1. Apply schema to Supabase
#    Supabase Dashboard → SQL Editor → paste schema/001_schema.sql → Run

# 2. Install backend dependencies
cd backend && npm install

# 3. Configure environment
cp ../.env.example .env
# Fill in SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY

# 4. Start API server
npm run dev         # development (nodemon)
npm start           # production

# 5. Run tests
npm test
```

---

## API Reference

### Clinics
| Method | Endpoint                          | Description                          |
|--------|-----------------------------------|--------------------------------------|
| GET    | /api/clinics                      | List all active clinics              |
| GET    | /api/clinics/:accountNo           | Fetch clinic by account number       |
| POST   | /api/clinics                      | Register new clinic                  |
| GET    | /api/clinics/:id/doctors          | List doctors in clinic               |
| POST   | /api/clinics/:id/doctors          | Register new doctor                  |
| GET    | /api/clinics/:id/analytics        | Booking analytics (30-day default)   |

### Doctors & Availability
| Method | Endpoint                              | Description                      |
|--------|---------------------------------------|----------------------------------|
| GET    | /api/doctors/:id/slots?date=YYYY-MM-DD | Open slots for a date           |
| POST   | /api/doctors/:id/availability         | Set weekly schedule              |
| DELETE | /api/doctors/:id                      | Soft-delete doctor               |
| GET    | /api/doctors/:id/agenda?date=...      | Doctor's daily agenda            |

### Appointments
| Method | Endpoint                              | Description                      |
|--------|---------------------------------------|----------------------------------|
| POST   | /api/appointments                     | Book a slot (→ pending)          |
| PATCH  | /api/appointments/:id/confirm         | Doctor confirms (→ confirmed)    |
| PATCH  | /api/appointments/:id/cancel          | Cancel appointment               |

---

## Concurrency Model

Three-layer protection against double-booking:

```
Layer 1 — Application (booking-service.js)
  ├── Check locked_at timestamp on existing pending row
  └── If within 30-second window → reject with SLOT_LOCKED

Layer 2 — Application (availability-engine.js)
  └── validateBuffer() checks all active appointments before insert

Layer 3 — Database (PostgreSQL)
  ├── UNIQUE INDEX on (doctor_id, date, time_slot) WHERE status='confirmed'
  ├── UNIQUE INDEX on (doctor_id, date, time_slot) WHERE status='pending'
  ├── trigger_enforce_buffer() validates buffer on every insert
  └── confirm_appointment_safe() uses SELECT FOR UPDATE NOWAIT
```

---

## Slot State Machine

```
[available] ──book()──▶ [pending] ──confirm()──▶ [confirmed]
                              │                        │
                              └──cancel()──▶ [cancelled]
                                                       │
                        [confirmed] ──cancel()──▶ [cancelled]
```

- **available**: free to book
- **pending**: requested, doctor not yet confirmed (30s lock active)
- **confirmed**: hard-blocked, slot invisible to other patients
- **cancelled**: freed up, becomes available again
- **buffer**: synthetic state — 5-min cooldown after any confirmed/pending slot

---

## Buffer Time Logic

Given: slot_duration = 30min, buffer = 5min

```
09:00 ──[APPT 30min]──▶ 09:30 ──[BUFFER 5min]──▶ 09:35
                                                     │
09:30 = buffer (cannot book)     10:00 = available ◀┘
```

Enforced at:
- `classifySlots()` in the availability engine (display layer)
- `validateBuffer()` before insert (application layer)
- `trigger_enforce_buffer()` DB trigger (database layer)

---

## Doctor Code Generation

Pattern: `DOC-{NAME_ABBREV_4}-{GLOBAL_SEQ_3}`

Examples:
- Dr. Sarah Chen   → `DOC-SARA-001`
- Dr. Marcus Webb  → `DOC-MARC-002`
- Dr. Priya Nair   → `DOC-PRIY-003`

Enforced unique by:
- `UNIQUE CONSTRAINT` on `doctors.doctor_code`
- Application-level collision check before insert
- Admin UI shows auto-generated code (read-only field)

---

## Clinic Account Number

Pattern: `CLN-{YEAR}-{SEQ_4}`

Example: `CLN-2024-0042`

Generated as a computed column in PostgreSQL using a sequence — guaranteed unique, never writable by users.

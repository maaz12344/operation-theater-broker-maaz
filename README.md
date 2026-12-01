# Operating Theatre Slot Broker

A real-time operating theatre scheduling, priority preemption, and tamper-evident audit ledger platform built with **MongoDB, Express, Angular 18, and Node.js (TypeScript)**.

## Architecture & Workspace Layout

- `packages/shared` (`@theatre-broker/shared`) — Pure TypeScript domain types, 5-minute time-cell math, DST-aware `Europe/London` UTC conversions, canonical JSON serialization, and `validateBookingPlacement` / `findNextValidSlot` shared identically between the Express backend and Angular frontend.
- `backend` — Express REST API + WebSocket broadcaster (`ws`), 5-step Saga atomic cell booking engine, downward-only cascade preemption engine, SHA-256 + Ed25519 hash-chained audit ledger, and automatic 7-day hospital schedule seeding.
- `frontend` — Angular 18 standalone-component SPA (`OnPush` change detection + Signals) with:
  - **Timeline**: Live horizontal multi-resource grid, drag-to-reschedule with browser-side validation, and Emergency What-If dry-run cascade preview.
  - **Bookings**: 5-minute soft hold workflow with live countdown, per-resource turnover occupancy checks, and manual-action booking resolution.
  - **Resources**: Live 5-minute `time_cells` grid inspector, E11000 duplicate-key collision visualization, 5-step Saga walkthrough, and dataset reset.
  - **Audit ledger**: Full SHA-256 hash-chain verifier, out-of-band tamper simulation, browser-side hash recomputation, Ed25519 checkpoint verification, and JSON audit export.

## Setup & Running

```bash
npm install
npm run build
npm run dev
```

The server listens on `http://0.0.0.0:3000` and serves the Angular frontend, REST API (`/api/*`), and WebSocket (`/ws`) from a single port.

If no local MongoDB daemon is reachable at `MONGO_URI`, the backend automatically starts a standalone `mongodb-memory-server` instance and seeds a 7-day hospital schedule.

## Tests

```bash
npm test
```

Runs 15 automated tests across `@theatre-broker/shared` and `backend` (including 50-way concurrent booking race, multi-resource rollback, turnover boundary, hold expiry without cron, double-hatted staff deduplication, dry-run & cascade preemption, `NEEDS_MANUAL_ACTION` fallback, and 20-way concurrent audit chain verification + tamper detection).

## Key Design Decisions & Trade-offs

1. **5-Minute Time-Cell Documents Without MongoDB Transactions**:
   Every booking claims deterministic `_id` documents (`${resourceId}|${cell}`) across all required resources (surgery + turnover buffer) via `insertMany(..., { ordered: false })`. Duplicate key `E11000` errors trigger immediate cleanup of partial claims and a `409` response with the next valid slot, working on standalone MongoDB without a replica set.
2. **Lazy Hold Expiry Without Cron Jobs**:
   Soft holds write `expiresAt` on both the booking and its time cells. Colliding claims check for expired `HOLD` cells, sweep them atomically, and retry, while `confirmHold` guards against mid-flight expiration with an `expiresAt > now` filter.
3. **Serialized Preemption & Audit Tail CAS**:
   Emergency cascades acquire a lease lock (`locks` collection) and execute against a rollback snapshot. Audit appends use an in-process queue plus compare-and-swap on `audit_meta` (`seq`) and sign the chain head with Ed25519 to detect tail truncation.

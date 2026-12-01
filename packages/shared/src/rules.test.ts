import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalStringify,
  computeCellsForSlot,
  hospitalLocalToUtcMs,
  intervalsOverlap,
  validateBookingPlacement,
} from './rules';
import { OccupiedSlot, Resource } from './types';

const resources: Resource[] = [
  { id: 'OT-1', name: 'OT-1', type: 'THEATRE', turnoverMinutes: 30 },
  { id: 'SURG-1', name: 'Dr. Mehta', type: 'SURGEON', turnoverMinutes: 15 },
  { id: 'ANES-1', name: 'Dr. Kulkarni', type: 'ANAESTHETIST', turnoverMinutes: 15 },
  { id: 'KIT-A', name: 'Kit A', type: 'EQUIPMENT', turnoverMinutes: 45 },
];
const resourceMap = new Map(resources.map((r) => [r.id, r]));

test('Edge Case 1: booking ending exactly when another buffer ends / begins does not overlap', () => {
  assert.equal(intervalsOverlap(1000, 2000, 2000, 3000), false);
  assert.equal(intervalsOverlap(1000, 2001, 2000, 3000), true);

  // Booking A: 09:00-10:00 (Kit A turnover 45m => busy until 10:45)
  const existing: OccupiedSlot[] = [
    {
      id: 'bk-1',
      procedure: 'Knee',
      priority: 'ELECTIVE',
      status: 'CONFIRMED',
      startMs: Date.parse('2026-12-01T09:00:00Z'),
      endMs: Date.parse('2026-12-01T10:00:00Z'),
      resources: {
        theatreId: 'OT-1',
        surgeonId: 'SURG-1',
        anaesthetistId: 'ANES-1',
        equipmentId: 'KIT-A',
      },
    },
  ];

  // Booking B starting exactly at 10:45 (when Kit A's 45-min buffer ends)
  const resOk = validateBookingPlacement({
    startMs: Date.parse('2026-12-01T10:45:00Z'),
    endMs: Date.parse('2026-12-01T11:45:00Z'),
    resources: {
      theatreId: 'OT-1',
      surgeonId: 'SURG-1',
      anaesthetistId: 'ANES-1',
      equipmentId: 'KIT-A',
    },
    resourceMap,
    existingSlots: existing,
    nowMs: Date.parse('2026-12-01T08:00:00Z'),
  });
  assert.equal(resOk.valid, true);

  // Booking C starting at 10:40 (overlaps last 5m of Kit A buffer)
  const resBad = validateBookingPlacement({
    startMs: Date.parse('2026-12-01T10:40:00Z'),
    endMs: Date.parse('2026-12-01T11:40:00Z'),
    resources: {
      theatreId: 'OT-1',
      surgeonId: 'SURG-1',
      anaesthetistId: 'ANES-1',
      equipmentId: 'KIT-A',
    },
    resourceMap,
    existingSlots: existing,
    nowMs: Date.parse('2026-12-01T08:00:00Z'),
  });
  assert.equal(resBad.valid, false);
  assert.equal(resBad.nextValidStartMs, Date.parse('2026-12-01T10:45:00Z'));
});

test('Edge Case 2: DST transition in Europe/London converts local to UTC accurately', () => {
  // 2026-03-29 is UK spring forward (GMT -> BST at 01:00 UTC)
  const beforeDst = hospitalLocalToUtcMs('2026-03-28', '09:00', 'Europe/London');
  const afterDst = hospitalLocalToUtcMs('2026-03-30', '09:00', 'Europe/London');
  assert.equal(new Date(beforeDst).toISOString(), '2026-03-28T09:00:00.000Z');
  assert.equal(new Date(afterDst).toISOString(), '2026-03-30T08:00:00.000Z');
});

test('Edge Case 3: double-hatted surgeon (also anaesthetist) is not double-counted', () => {
  const startMs = Date.parse('2026-12-01T09:00:00Z');
  const endMs = Date.parse('2026-12-01T10:00:00Z'); // 12 cells + 3 turnover = 15 cells for SURG-1
  const cells = computeCellsForSlot(
    startMs,
    endMs,
    {
      theatreId: 'OT-1',
      surgeonId: 'SURG-1',
      anaesthetistId: 'SURG-1',
      equipmentId: 'KIT-A',
    },
    resourceMap
  );
  const surgCells = cells.filter((c) => c.resourceId === 'SURG-1');
  assert.equal(surgCells.length, 15);
});

test('canonicalStringify produces identical output regardless of key order', () => {
  const a = canonicalStringify({ b: 2, a: { y: 1, x: 0 } });
  const b = canonicalStringify({ a: { x: 0, y: 1 }, b: 2 });
  assert.equal(a, b);
});

import dotenv from 'dotenv';
import path from 'node:path';
import { Db } from 'mongodb';
import { getHospitalDateString, hospitalLocalToUtcMs, Resource } from '@theatre-broker/shared';
import { createBooking, createHold } from './broker';
import { closeMongo, connectToMongo, getCollections } from './db';
import { LiveBroadcaster } from './ws';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config();

export const DEFAULT_RESOURCES: Resource[] = [
  { id: 'OT-1', name: 'OT-1', subtitle: 'Main Ortho & General', type: 'THEATRE', turnoverMinutes: 30 },
  { id: 'OT-2', name: 'OT-2', subtitle: 'Spine & Emergency', type: 'THEATRE', turnoverMinutes: 30 },
  { id: 'SURG-MEHTA', name: 'Dr. Mehta', subtitle: 'Orthopaedic & General', type: 'SURGEON', turnoverMinutes: 15 },
  { id: 'SURG-IYER', name: 'Dr. Iyer', subtitle: 'General Surgery', type: 'SURGEON', turnoverMinutes: 15 },
  { id: 'SURG-RAO', name: 'Dr. Rao', subtitle: 'Neuro & Spine', type: 'SURGEON', turnoverMinutes: 15 },
  { id: 'ANES-KULKARNI', name: 'Dr. Kulkarni', subtitle: 'Senior Anaesthetist', type: 'ANAESTHETIST', turnoverMinutes: 15 },
  { id: 'ANES-SHAH', name: 'Dr. Shah', subtitle: 'Acute Anaesthetist', type: 'ANAESTHETIST', turnoverMinutes: 15 },
  { id: 'ANES-NAIR', name: 'Dr. Nair', subtitle: 'Neuro Anaesthetist', type: 'ANAESTHETIST', turnoverMinutes: 15 },
  { id: 'KIT-A', name: 'Kit A', subtitle: 'ortho', type: 'EQUIPMENT', turnoverMinutes: 45 },
  { id: 'KIT-B', name: 'Kit B', subtitle: 'general', type: 'EQUIPMENT', turnoverMinutes: 45 },
  { id: 'KIT-C', name: 'Kit C', subtitle: 'spine', type: 'EQUIPMENT', turnoverMinutes: 45 },
];

export async function ensureResourcesSeeded(db: Db): Promise<void> {
  const cols = getCollections(db);
  const count = await cols.resources.countDocuments();
  if (count === 0) {
    await cols.resources.insertMany(
      DEFAULT_RESOURCES.map((r) => ({ ...r, _id: r.id }))
    );
  }
}

export async function seedDatabase(db: Db, reset = true): Promise<{ bookingsCreated: number }> {
  const cols = getCollections(db);
  const broadcaster = new LiveBroadcaster();

  if (reset) {
    await Promise.all([
      cols.resources.deleteMany({}),
      cols.bookings.deleteMany({}),
      cols.timeCells.deleteMany({}),
      cols.operations.deleteMany({}),
      cols.auditEvents.deleteMany({}),
      cols.auditMeta.deleteMany({}),
      cols.locks.deleteMany({}),
    ]);
  }

  await ensureResourcesSeeded(db);

  const todayMs = Date.now();
  const dayOffsetDate = (offsetDays: number): string =>
    getHospitalDateString(todayMs + offsetDays * 24 * 60 * 60 * 1000, 'Europe/London');

  const slot = (dayOffset: number, startHHMM: string, durationMin: number) => {
    const dateStr = dayOffsetDate(dayOffset);
    const startMs = hospitalLocalToUtcMs(dateStr, startHHMM, 'Europe/London');
    const endMs = startMs + durationMin * 60 * 1000;
    return {
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(endMs).toISOString(),
    };
  };

  let created = 0;

  // Day 0 (Today) — matches reference timeline & enables immediate what-if emergency demo
  const day0Bookings: Array<{
    procedure: string;
    priority: 'EMERGENCY' | 'URGENT' | 'ELECTIVE';
    start: string;
    dur: number;
    theatreId: string;
    surgeonId: string;
    anaesthetistId: string;
    equipmentId: string;
  }> = [
    {
      procedure: 'Knee replacement',
      priority: 'ELECTIVE',
      start: '08:00',
      dur: 150,
      theatreId: 'OT-1',
      surgeonId: 'SURG-MEHTA',
      anaesthetistId: 'ANES-KULKARNI',
      equipmentId: 'KIT-A',
    },
    {
      procedure: 'Appendix',
      priority: 'URGENT',
      start: '09:00',
      dur: 60,
      theatreId: 'OT-2',
      surgeonId: 'SURG-IYER',
      anaesthetistId: 'ANES-SHAH',
      equipmentId: 'KIT-B',
    },
    {
      procedure: 'Cholecystectomy',
      priority: 'URGENT',
      start: '11:00',
      dur: 90,
      theatreId: 'OT-1',
      surgeonId: 'SURG-IYER',
      anaesthetistId: 'ANES-SHAH',
      equipmentId: 'KIT-B',
    },
    {
      procedure: 'Spine fusion',
      priority: 'ELECTIVE',
      start: '11:30',
      dur: 210,
      theatreId: 'OT-2',
      surgeonId: 'SURG-RAO',
      anaesthetistId: 'ANES-NAIR',
      equipmentId: 'KIT-C',
    },
    {
      procedure: 'Hernia repair',
      priority: 'ELECTIVE',
      start: '13:00',
      dur: 90,
      theatreId: 'OT-1',
      surgeonId: 'SURG-MEHTA',
      anaesthetistId: 'ANES-KULKARNI',
      equipmentId: 'KIT-A',
    },
  ];

  for (const b of day0Bookings) {
    const { startUtc, endUtc } = slot(0, b.start, b.dur);
    await createBooking(db, broadcaster, {
      procedure: b.procedure,
      priority: b.priority,
      startUtc,
      endUtc,
      resources: {
        theatreId: b.theatreId,
        surgeonId: b.surgeonId,
        anaesthetistId: b.anaesthetistId,
        equipmentId: b.equipmentId,
      },
    });
    created++;
  }

  // Active 5-minute hold on Today 15:30-17:00
  const holdSlot = slot(0, '15:30', 90);
  await createHold(db, broadcaster, {
    procedure: 'Hernia #2',
    priority: 'ELECTIVE',
    startUtc: holdSlot.startUtc,
    endUtc: holdSlot.endUtc,
    resources: {
      theatreId: 'OT-1',
      surgeonId: 'SURG-MEHTA',
      anaesthetistId: 'ANES-KULKARNI',
      equipmentId: 'KIT-A',
    },
  });
  created++;

  // Days 1..6 — Busy realistic hospital week
  const weekTemplates = [
    {
      procedure: 'Hip arthroplasty',
      priority: 'ELECTIVE' as const,
      start: '08:00',
      dur: 120,
      theatreId: 'OT-1',
      surgeonId: 'SURG-MEHTA',
      anaesthetistId: 'ANES-KULKARNI',
      equipmentId: 'KIT-A',
    },
    {
      procedure: 'Laparoscopic appendectomy',
      priority: 'URGENT' as const,
      start: '08:30',
      dur: 75,
      theatreId: 'OT-2',
      surgeonId: 'SURG-IYER',
      anaesthetistId: 'ANES-SHAH',
      equipmentId: 'KIT-B',
    },
    {
      procedure: 'Lumbar decompression',
      priority: 'ELECTIVE' as const,
      start: '11:00',
      dur: 150,
      theatreId: 'OT-2',
      surgeonId: 'SURG-RAO',
      anaesthetistId: 'ANES-NAIR',
      equipmentId: 'KIT-C',
    },
    {
      procedure: 'ACL reconstruction',
      priority: 'ELECTIVE' as const,
      start: '11:30',
      dur: 105,
      theatreId: 'OT-1',
      surgeonId: 'SURG-MEHTA',
      anaesthetistId: 'ANES-KULKARNI',
      equipmentId: 'KIT-A',
    },
    {
      procedure: 'Bowel resection',
      priority: 'URGENT' as const,
      start: '14:30',
      dur: 120,
      theatreId: 'OT-1',
      surgeonId: 'SURG-IYER',
      anaesthetistId: 'ANES-SHAH',
      equipmentId: 'KIT-B',
    },
    {
      procedure: 'Cervical discectomy',
      priority: 'ELECTIVE' as const,
      start: '15:00',
      dur: 120,
      theatreId: 'OT-2',
      surgeonId: 'SURG-RAO',
      anaesthetistId: 'ANES-NAIR',
      equipmentId: 'KIT-C',
    },
  ];

  for (let day = 1; day <= 6; day++) {
    for (const tpl of weekTemplates) {
      const { startUtc, endUtc } = slot(day, tpl.start, tpl.dur);
      await createBooking(db, broadcaster, {
        procedure: `${tpl.procedure} (Day +${day})`,
        priority: tpl.priority,
        startUtc,
        endUtc,
        resources: {
          theatreId: tpl.theatreId,
          surgeonId: tpl.surgeonId,
          anaesthetistId: tpl.anaesthetistId,
          equipmentId: tpl.equipmentId,
        },
      });
      created++;
    }
  }

  return { bookingsCreated: created };
}

if (require.main === module) {
  (async () => {
    const { client, db } = await connectToMongo();
    try {
      const res = await seedDatabase(db, true);
      console.log(`[seed] Seeded ${res.bookingsCreated} bookings/holds and audit ledger.`);
    } finally {
      await closeMongo(client);
    }
  })().catch((err) => {
    console.error('[seed] Failed:', err);
    process.exit(1);
  });
}

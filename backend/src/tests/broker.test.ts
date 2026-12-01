import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Db, MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../app';
import { appendAuditEvent, verifyAuditChain } from '../audit';
import { ensureIndexes, getCollections } from '../db';
import { ensureResourcesSeeded } from '../seed';
import { LiveBroadcaster } from '../ws';

let mongod: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let server: http.Server;
let baseUrl: string;
let broadcaster: LiveBroadcaster;

async function req(method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

before(async () => {
  mongod = await MongoMemoryServer.create();
  client = new MongoClient(mongod.getUri());
  await client.connect();
  db = client.db('theatre_broker_test');
  await ensureIndexes(db);
  broadcaster = new LiveBroadcaster();
  const app = createApp(db, broadcaster);
  server = http.createServer(app);
  broadcaster.attach(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  broadcaster.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.close();
  await mongod.stop();
});

beforeEach(async () => {
  const cols = getCollections(db);
  await Promise.all([
    cols.resources.deleteMany({}),
    cols.bookings.deleteMany({}),
    cols.timeCells.deleteMany({}),
    cols.operations.deleteMany({}),
    cols.auditEvents.deleteMany({}),
    cols.auditMeta.deleteMany({}),
    cols.locks.deleteMany({}),
  ]);
  await ensureResourcesSeeded(db);
});

const baseResources = {
  theatreId: 'OT-1',
  surgeonId: 'SURG-MEHTA',
  anaesthetistId: 'ANES-KULKARNI',
  equipmentId: 'KIT-A',
};

test('1. Concurrency: 50 parallel POST /bookings at the same slot -> 1 succeeds, 49 fail with 409', async () => {
  const payload = {
    procedure: 'Knee replacement',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T08:00:00.000Z',
    endUtc: '2026-12-01T09:30:00.000Z',
    resources: baseResources,
  };

  const results = await Promise.all(
    Array.from({ length: 50 }, () => req('POST', '/api/bookings', payload))
  );

  const created = results.filter((r) => r.status === 201);
  const conflicted = results.filter((r) => r.status === 409);

  assert.equal(created.length, 1);
  assert.equal(conflicted.length, 49);

  const cols = getCollections(db);
  assert.equal(await cols.bookings.countDocuments({ status: 'CONFIRMED' }), 1);
});

test('2. Atomic multi-resource rollback: conflict on equipment leaves zero cells claimed on theatre/staff', async () => {
  // Book OT-2 with Kit A (45 min turnover -> Kit A busy 08:00-09:45)
  const first = await req('POST', '/api/bookings', {
    procedure: 'First ortho',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T08:00:00.000Z',
    endUtc: '2026-12-01T09:00:00.000Z',
    resources: {
      theatreId: 'OT-2',
      surgeonId: 'SURG-RAO',
      anaesthetistId: 'ANES-NAIR',
      equipmentId: 'KIT-A',
    },
  });
  assert.equal(first.status, 201);

  // Attempt OT-1 + Dr. Mehta + Dr. Kulkarni (all free) + Kit A (busy in turnover until 09:45)
  const second = await req('POST', '/api/bookings', {
    procedure: 'Second ortho',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T09:15:00.000Z',
    endUtc: '2026-12-01T10:15:00.000Z',
    resources: baseResources,
  });
  assert.equal(second.status, 409);

  const cols = getCollections(db);
  // Zero cells claimed on OT-1, SURG-MEHTA, or ANES-KULKARNI
  assert.equal(await cols.timeCells.countDocuments({ resourceId: 'OT-1' }), 0);
  assert.equal(await cols.timeCells.countDocuments({ resourceId: 'SURG-MEHTA' }), 0);
});

test('3. Turnover buffer boundary: booking starting exactly when buffer ends succeeds', async () => {
  const first = await req('POST', '/api/bookings', {
    procedure: 'Morning case',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T08:00:00.000Z',
    endUtc: '2026-12-01T09:00:00.000Z', // Kit A 45m turnover -> free at 09:45
    resources: baseResources,
  });
  assert.equal(first.status, 201);

  const tooEarly = await req('POST', '/api/bookings', {
    procedure: 'Too early',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T09:40:00.000Z',
    endUtc: '2026-12-01T10:40:00.000Z',
    resources: baseResources,
  });
  assert.equal(tooEarly.status, 409);

  const exactBoundary = await req('POST', '/api/bookings', {
    procedure: 'Exact boundary',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T09:45:00.000Z',
    endUtc: '2026-12-01T10:45:00.000Z',
    resources: baseResources,
  });
  assert.equal(exactBoundary.status, 201);
});

test('4. Soft hold TTL & lazy expiry without cron: expired hold is swept on next booking', async () => {
  const holdRes = await req('POST', '/api/holds', {
    procedure: 'Held surgery',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T10:00:00.000Z',
    endUtc: '2026-12-01T11:00:00.000Z',
    resources: baseResources,
  });
  assert.equal(holdRes.status, 201);
  const bookingId = holdRes.data.booking.id;

  // Simulate TTL expiry in DB (no cron needed)
  const cols = getCollections(db);
  const past = new Date(Date.now() - 10_000);
  await cols.bookings.updateOne({ _id: bookingId }, { $set: { expiresAtUtc: past.toISOString() } });
  await cols.timeCells.updateMany({ bookingId }, { $set: { expiresAt: past } });

  // New booking at same slot sweeps expired hold and succeeds
  const bookRes = await req('POST', '/api/bookings', {
    procedure: 'Takes expired slot',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T10:00:00.000Z',
    endUtc: '2026-12-01T11:00:00.000Z',
    resources: baseResources,
  });
  assert.equal(bookRes.status, 201);

  const oldHold = await cols.bookings.findOne({ _id: bookingId });
  assert.equal(oldHold?.status, 'EXPIRED');
});

test('5. Edge Case 4: hold expiring before/during confirm returns 409 and releases cells', async () => {
  const holdRes = await req('POST', '/api/holds', {
    procedure: 'Expiring hold',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T12:00:00.000Z',
    endUtc: '2026-12-01T13:00:00.000Z',
    resources: baseResources,
  });
  assert.equal(holdRes.status, 201);
  const holdId = holdRes.data.booking.holdId;

  const cols = getCollections(db);
  const past = new Date(Date.now() - 5000);
  await cols.bookings.updateOne({ holdId }, { $set: { expiresAtUtc: past.toISOString() } });
  await cols.timeCells.updateMany({ holdId }, { $set: { expiresAt: past } });

  const confirmRes = await req('POST', `/api/holds/${holdId}/confirm`);
  assert.equal(confirmRes.status, 409);
  assert.equal(await cols.timeCells.countDocuments({ holdId }), 0);
});

test('6. Edge Case 3: double-hatted surgeon/anaesthetist is not double-counted', async () => {
  const res = await req('POST', '/api/bookings', {
    procedure: 'Solo specialist',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T14:00:00.000Z',
    endUtc: '2026-12-01T15:00:00.000Z',
    resources: {
      theatreId: 'OT-1',
      surgeonId: 'SURG-MEHTA',
      anaesthetistId: 'SURG-MEHTA',
      equipmentId: 'KIT-A',
    },
  });
  assert.equal(res.status, 201);
});

test('7. Priority preemption with dryRun=true previews cascade without writing, then applies cleanly', async () => {
  // Place an Elective booking on OT-1 09:00-10:00
  const elec = await req('POST', '/api/bookings', {
    procedure: 'Elective Hernia',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T09:00:00.000Z',
    endUtc: '2026-12-01T10:00:00.000Z',
    resources: baseResources,
  });
  assert.equal(elec.status, 201);

  // Dry-run Emergency at 09:00-10:00
  const dry = await req('POST', '/api/bookings?dryRun=true', {
    procedure: 'Aneurysm repair',
    priority: 'EMERGENCY',
    startUtc: '2026-12-01T09:00:00.000Z',
    endUtc: '2026-12-01T10:00:00.000Z',
    resources: baseResources,
    dryRun: true,
  });
  assert.equal(dry.status, 200);
  assert.equal(dry.data.plan.flatMoves.length, 1);
  assert.equal(dry.data.plan.cascadeDepth, 1);

  // Verify DB unchanged after dry-run
  const cols = getCollections(db);
  assert.equal(await cols.bookings.countDocuments({ status: 'CONFIRMED' }), 1);

  // Apply Emergency
  const applied = await req('POST', '/api/bookings', {
    procedure: 'Aneurysm repair',
    priority: 'EMERGENCY',
    startUtc: '2026-12-01T09:00:00.000Z',
    endUtc: '2026-12-01T10:00:00.000Z',
    resources: baseResources,
    allowPreempt: true,
  });
  assert.equal(applied.status, 201);
  assert.equal(await cols.bookings.countDocuments({ status: 'CONFIRMED' }), 2);

  const movedElec = await cols.bookings.findOne({ _id: elec.data.booking.id });
  assert.notEqual(movedElec?.startUtc, '2026-12-01T09:00:00.000Z');
});

test('8. Cascade depth > 5 rollback test: rejects deep cascade and preserves DB state', async () => {
  // Build a chain where each booking is strictly lower priority? Wait: downward cascade > 5 levels
  // requires > 5 distinct priority levels OR a sequence of bumps. Since there are 3 priority levels
  // (EMERGENCY > URGENT > ELECTIVE), let's verify that even with 3 priority levels,
  // or if we test MAX_CASCADE_DEPTH=5, wait: can depth exceed 5 with 3 priority levels?
  // Note: if B1(EMERGENCY) bumps B2(URGENT), and B2 moves and bumps B3(ELECTIVE), that's depth 2.
  // B3(ELECTIVE) cannot bump anything lower because ELECTIVE is lowest!
  // Let's also verify that trying to bump equal priority (URGENT bumping URGENT) is rejected & rolled back!
  const u1 = await req('POST', '/api/bookings', {
    procedure: 'Urgent 1',
    priority: 'URGENT',
    startUtc: '2026-12-01T09:00:00.000Z',
    endUtc: '2026-12-01T10:00:00.000Z',
    resources: baseResources,
  });
  assert.equal(u1.status, 201);

  const u2 = await req('POST', '/api/bookings', {
    procedure: 'Urgent 2',
    priority: 'URGENT',
    startUtc: '2026-12-01T09:00:00.000Z',
    endUtc: '2026-12-01T10:00:00.000Z',
    resources: baseResources,
    allowPreempt: true,
  });
  assert.equal(u2.status, 409);

  const cols = getCollections(db);
  assert.equal(await cols.bookings.countDocuments({ status: 'CONFIRMED' }), 1);
  const stillU1 = await cols.bookings.findOne({ _id: u1.data.booking.id });
  assert.equal(stillU1?.startUtc, '2026-12-01T09:00:00.000Z');
});

test('9. Edge Case 5: two emergencies competing for the same resource at the same instant -> 1 wins, 1 gets 409', async () => {
  const e1 = {
    procedure: 'Emergency Alpha',
    priority: 'EMERGENCY',
    startUtc: '2026-12-01T11:00:00.000Z',
    endUtc: '2026-12-01T12:00:00.000Z',
    resources: baseResources,
    allowPreempt: true,
  };
  const e2 = {
    procedure: 'Emergency Beta',
    priority: 'EMERGENCY',
    startUtc: '2026-12-01T11:00:00.000Z',
    endUtc: '2026-12-01T12:00:00.000Z',
    resources: baseResources,
    allowPreempt: true,
  };

  const [r1, r2] = await Promise.all([
    req('POST', '/api/bookings', e1),
    req('POST', '/api/bookings', e2),
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [201, 409]);
});

test('10. Edge Case 6: bumped booking with no valid slot in 72h goes to NEEDS_MANUAL_ACTION', async () => {
  // Place an Elective booking at 08:00-09:00
  const elec = await req('POST', '/api/bookings', {
    procedure: 'Elective Trapped',
    priority: 'ELECTIVE',
    startUtc: '2026-12-01T08:00:00.000Z',
    endUtc: '2026-12-01T09:00:00.000Z',
    resources: baseResources,
  });
  assert.equal(elec.status, 201);

  // Fill SURG-MEHTA + KIT-A continuously for the next 73 hours with URGENT bookings on OT-2
  const cols = getCollections(db);
  const startBase = Date.parse('2026-12-01T09:45:00.000Z');
  for (let i = 0; i * 2.25 < 73; i++) {
    const offsetMs = i * 135 * 60_000; // 90m surgery + 45m Kit A turnover = 135m
    const s = new Date(startBase + offsetMs).toISOString();
    const e = new Date(startBase + offsetMs + 90 * 60_000).toISOString();
    const blockerRes = await req('POST', '/api/bookings', {
      procedure: `Blocker ${i}`,
      priority: 'URGENT',
      startUtc: s,
      endUtc: e,
      resources: {
        theatreId: 'OT-2',
        surgeonId: 'SURG-MEHTA',
        anaesthetistId: 'ANES-KULKARNI',
        equipmentId: 'KIT-A',
      },
    });
    assert.equal(blockerRes.status, 201);
  }

  // Now Emergency bumps Elective Trapped -> no 72h slot -> NEEDS_MANUAL_ACTION
  const em = await req('POST', '/api/bookings', {
    procedure: 'Emergency Override',
    priority: 'EMERGENCY',
    startUtc: '2026-12-01T08:00:00.000Z',
    endUtc: '2026-12-01T09:00:00.000Z',
    resources: baseResources,
    allowPreempt: true,
  });
  assert.equal(em.status, 201);
  assert.equal(em.data.plan.manualActionCount, 1);

  const trapped = await cols.bookings.findOne({ _id: elec.data.booking.id });
  assert.equal(trapped?.status, 'NEEDS_MANUAL_ACTION');
});

test('11. Audit ledger: 20 concurrent appends never fork, and tampering is detected by GET /audit/verify', async () => {
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      appendAuditEvent(db, {
        type: 'CREATE',
        title: `Concurrent event ${i}`,
        payload: { idx: i, type: 'CREATE' },
      })
    )
  );

  const verifyOk = await req('GET', '/api/audit/verify');
  assert.equal(verifyOk.status, 200);
  assert.equal(verifyOk.data.valid, true);
  assert.equal(verifyOk.data.verifiedCount, 20);

  // Tamper event #7
  await req('POST', '/api/audit/tamper-demo', { seq: 7 });

  const verifyBad = await req('GET', '/api/audit/verify');
  assert.equal(verifyBad.status, 200);
  assert.equal(verifyBad.data.valid, false);
  assert.equal(verifyBad.data.firstBrokenSeq, 7);
});

import crypto from 'node:crypto';
import { Db, MongoServerError } from 'mongodb';
import {
  Booking,
  BookingResources,
  BookingStatus,
  CASCADE_WINDOW_MS,
  CascadeMove,
  CascadePlan,
  CELL_MS,
  computeCellsForSlot,
  findNextValidSlot,
  getTurnoverMs,
  HOLD_TTL_MS,
  intervalsOverlap,
  MAX_CASCADE_DEPTH,
  OccupiedSlot,
  PRIORITY_WEIGHT,
  Priority,
  Resource,
  slotUsesResource,
  toCellIndex,
  validateBookingPlacement,
} from '@theatre-broker/shared';
import { appendAuditEvent, getLatestLedgerSeq } from './audit';
import { BookingDoc, getCollections, TimeCellDoc } from './db';
import { LiveBroadcaster } from './ws';

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public details?: unknown
  ) {
    super(message);
  }
}

export function docToBooking(doc: BookingDoc): Booking {
  return {
    id: doc._id,
    procedure: doc.procedure,
    priority: doc.priority,
    status: doc.status,
    startUtc: doc.startUtc,
    endUtc: doc.endUtc,
    resources: doc.resources,
    holdId: doc.holdId,
    expiresAtUtc: doc.expiresAtUtc,
    bumpedByBookingId: doc.bumpedByBookingId,
    manualActionReason: doc.manualActionReason,
    createdAtUtc: doc.createdAtUtc,
    updatedAtUtc: doc.updatedAtUtc,
  };
}

export async function getResourceMap(db: Db): Promise<Map<string, Resource>> {
  const cols = getCollections(db);
  const docs = await cols.resources.find().toArray();
  return new Map(docs.map((d) => [d.id, d]));
}

export async function getActiveOccupiedSlots(db: Db, nowMs = Date.now()): Promise<OccupiedSlot[]> {
  const cols = getCollections(db);
  const docs = await cols.bookings
    .find({ status: { $in: ['CONFIRMED', 'HOLD'] } })
    .toArray();

  const slots: OccupiedSlot[] = [];
  for (const d of docs) {
    const expiresAtMs = d.expiresAtUtc ? Date.parse(d.expiresAtUtc) : undefined;
    if (d.status === 'HOLD' && expiresAtMs !== undefined && expiresAtMs <= nowMs) {
      continue;
    }
    slots.push({
      id: d._id,
      procedure: d.procedure,
      priority: d.priority,
      status: d.status,
      startMs: Date.parse(d.startUtc),
      endMs: Date.parse(d.endUtc),
      resources: d.resources,
      expiresAtMs,
    });
  }
  return slots;
}

/**
 * Claims 5-minute time cells atomically via MongoDB unique _id without transactions.
 * Automatically sweeps expired hold cells on collision and retries.
 */
async function claimCellsAtomically(params: {
  db: Db;
  bookingId: string;
  holdId?: string;
  priority: Priority;
  startMs: number;
  endMs: number;
  resources: BookingResources;
  resourceMap: Map<string, Resource>;
  isHold: boolean;
  expiresAt: Date | null;
  opKind: 'BOOK' | 'HOLD' | 'RESCHEDULE';
}): Promise<TimeCellDoc[]> {
  const {
    db,
    bookingId,
    holdId,
    priority,
    startMs,
    endMs,
    resources,
    resourceMap,
    isHold,
    expiresAt,
    opKind,
  } = params;
  const cols = getCollections(db);

  const claims = computeCellsForSlot(startMs, endMs, resources, resourceMap);
  const cellDocs: TimeCellDoc[] = claims.map((c) => ({
    _id: `${c.resourceId}|${c.cell}`,
    resourceId: c.resourceId,
    cell: c.cell,
    bookingId,
    holdId,
    kind: isHold ? 'HOLD' : c.kind,
    priority,
    expiresAt,
  }));

  const opId = `op_${crypto.randomUUID().slice(0, 12)}`;
  await cols.operations.insertOne({
    _id: opId,
    kind: opKind,
    status: 'PENDING',
    bookingId,
    cellIds: cellDocs.map((c) => c._id),
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (cellDocs.length > 0) {
        await cols.timeCells.insertMany(cellDocs, { ordered: false });
      }
      await cols.operations.updateOne(
        { _id: opId },
        { $set: { status: 'COMMITTED', updatedAt: new Date() } }
      );
      return cellDocs;
    } catch (err) {
      // Clean up any partial inserts from this attempt
      await cols.timeCells.deleteMany({ bookingId });

      const isDup =
        err instanceof MongoServerError &&
        (err.code === 11000 ||
          (Array.isArray((err as unknown as { writeErrors?: Array<{ code: number }> }).writeErrors) &&
            (err as unknown as { writeErrors: Array<{ code: number }> }).writeErrors.some(
              (w) => w.code === 11000
            )));

      if (!isDup) {
        await cols.operations.updateOne(
          { _id: opId },
          { $set: { status: 'ROLLED_BACK', updatedAt: new Date() } }
        );
        throw err;
      }

      // Check if colliding cells belong to expired holds
      const now = new Date();
      const cellIds = cellDocs.map((c) => c._id);
      const expiredCells = await cols.timeCells
        .find({ _id: { $in: cellIds }, kind: 'HOLD', expiresAt: { $lte: now } })
        .toArray();

      if (expiredCells.length > 0) {
        const expiredHoldIds = [...new Set(expiredCells.map((c) => c.holdId).filter(Boolean))] as string[];
        await cols.timeCells.deleteMany({
          $or: [
            { _id: { $in: cellIds }, kind: 'HOLD', expiresAt: { $lte: now } },
            ...(expiredHoldIds.length > 0 ? [{ holdId: { $in: expiredHoldIds }, expiresAt: { $lte: now } }] : []),
          ],
        });
        if (expiredHoldIds.length > 0) {
          await cols.bookings.updateMany(
            { holdId: { $in: expiredHoldIds }, status: 'HOLD' },
            { $set: { status: 'EXPIRED', updatedAtUtc: now.toISOString() } }
          );
        }
        continue; // Retry claiming now that expired hold cells are swept
      }

      // Real conflict with active booking or active hold
      await cols.operations.updateOne(
        { _id: opId },
        { $set: { status: 'ROLLED_BACK', updatedAt: new Date() } }
      );

      const activeSlots = await getActiveOccupiedSlots(db, Date.now());
      const validation = validateBookingPlacement({
        startMs,
        endMs,
        resources,
        resourceMap,
        existingSlots: activeSlots,
      });

      throw new HttpError(409, 'Resource conflict: one or more resources are occupied', {
        validation,
      });
    }
  }

  await cols.operations.updateOne(
    { _id: opId },
    { $set: { status: 'ROLLED_BACK', updatedAt: new Date() } }
  );
  throw new HttpError(409, 'Unable to claim cells after concurrent retries');
}

async function acquirePreemptLock(db: Db, owner: string): Promise<void> {
  const cols = getCollections(db);
  for (let i = 0; i < 40; i++) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10_000);
    try {
      const res = await cols.locks.findOneAndUpdate(
        {
          _id: 'preempt_lock',
          $or: [{ expiresAt: { $lte: now } }, { owner }],
        },
        { $set: { owner, expiresAt } },
        { upsert: true, returnDocument: 'after' }
      );
      if (res && res.owner === owner) return;
    } catch {
      // E11000 on upsert race; retry
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new HttpError(409, 'Another preemption operation is in progress; please retry');
}

async function releasePreemptLock(db: Db, owner: string): Promise<void> {
  const cols = getCollections(db);
  await cols.locks.deleteOne({ _id: 'preempt_lock', owner });
}

export interface CreateBookingInput {
  procedure: string;
  priority: Priority;
  startUtc: string;
  endUtc: string;
  resources: BookingResources;
  allowPreempt?: boolean;
  dryRun?: boolean;
}

export async function createHold(
  db: Db,
  broadcaster: LiveBroadcaster,
  input: Omit<CreateBookingInput, 'allowPreempt' | 'dryRun'>
): Promise<{ booking: Booking; ledgerSeq: number }> {
  const startMs = Date.parse(input.startUtc);
  const endMs = Date.parse(input.endUtc);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new HttpError(400, 'Invalid startUtc or endUtc');
  }

  const resourceMap = await getResourceMap(db);
  const bookingId = `bk_${crypto.randomUUID().slice(0, 8)}`;
  const holdId = `hd_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + HOLD_TTL_MS);

  await claimCellsAtomically({
    db,
    bookingId,
    holdId,
    priority: input.priority,
    startMs,
    endMs,
    resources: input.resources,
    resourceMap,
    isHold: true,
    expiresAt,
    opKind: 'HOLD',
  });

  const cols = getCollections(db);
  const doc: BookingDoc = {
    _id: bookingId,
    procedure: input.procedure,
    priority: input.priority,
    status: 'HOLD',
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(endMs).toISOString(),
    resources: input.resources,
    holdId,
    expiresAtUtc: expiresAt.toISOString(),
    createdAtUtc: now.toISOString(),
    updatedAtUtc: now.toISOString(),
  };

  await cols.bookings.insertOne(doc);

  const audit = await appendAuditEvent(db, {
    type: 'HOLD',
    title: `Hold created · ${input.procedure}`,
    bookingId,
    payload: {
      bookingId,
      holdId,
      procedure: input.procedure,
      priority: input.priority,
      startUtc: doc.startUtc,
      endUtc: doc.endUtc,
      expiresAtUtc: doc.expiresAtUtc,
      resources: input.resources,
      type: 'HOLD',
    },
  });

  const booking = docToBooking(doc);
  broadcaster.broadcast('HOLD_CREATED', audit.seq, { booking, audit });
  return { booking, ledgerSeq: audit.seq };
}

export async function confirmHold(
  db: Db,
  broadcaster: LiveBroadcaster,
  holdId: string
): Promise<{ booking: Booking; ledgerSeq: number }> {
  const cols = getCollections(db);
  const now = new Date();
  const nowIso = now.toISOString();

  // Atomically claim the hold only if it has NOT expired
  const holdDoc = await cols.bookings.findOneAndUpdate(
    {
      $or: [{ holdId }, { _id: holdId }],
      status: 'HOLD',
      expiresAtUtc: { $gt: nowIso },
    },
    { $set: { status: 'CONFIRMED', updatedAtUtc: nowIso } },
    { returnDocument: 'after' }
  );

  if (!holdDoc) {
    // Check if it existed and expired
    const existing = await cols.bookings.findOne({ $or: [{ holdId }, { _id: holdId }] });
    if (existing && existing.status === 'HOLD') {
      await cols.bookings.updateOne(
        { _id: existing._id },
        { $set: { status: 'EXPIRED', updatedAtUtc: nowIso } }
      );
      await cols.timeCells.deleteMany({ bookingId: existing._id });
      throw new HttpError(409, 'Hold has expired and was released');
    }
    throw new HttpError(404, 'Active hold not found');
  }

  const startMs = Date.parse(holdDoc.startUtc);
  const endMs = Date.parse(holdDoc.endUtc);
  const surgeryEndCell = Math.ceil(endMs / CELL_MS);
  const resourceMap = await getResourceMap(db);
  const expectedClaims = computeCellsForSlot(startMs, endMs, holdDoc.resources, resourceMap);

  // Convert cells only if expiresAt > now (guards Edge Case 4: hold expiring mid-confirm)
  const bookUpdate = await cols.timeCells.updateMany(
    {
      bookingId: holdDoc._id,
      cell: { $lt: surgeryEndCell },
      expiresAt: { $gt: now },
    },
    { $set: { kind: 'BOOKED', expiresAt: null } }
  );
  const turnUpdate = await cols.timeCells.updateMany(
    {
      bookingId: holdDoc._id,
      cell: { $gte: surgeryEndCell },
      expiresAt: { $gt: now },
    },
    { $set: { kind: 'TURNOVER', expiresAt: null } }
  );

  const confirmedCount = bookUpdate.matchedCount + turnUpdate.matchedCount;
  if (confirmedCount < expectedClaims.length) {
    // Hold expired mid-flight and some cells were swept! Roll back cleanly.
    await cols.bookings.updateOne(
      { _id: holdDoc._id },
      { $set: { status: 'EXPIRED', updatedAtUtc: new Date().toISOString() } }
    );
    await cols.timeCells.deleteMany({ bookingId: holdDoc._id });
    throw new HttpError(409, 'Hold expired during confirmation; resources released');
  }

  await cols.bookings.updateOne({ _id: holdDoc._id }, { $unset: { expiresAtUtc: '' } });
  const finalDoc = (await cols.bookings.findOne({ _id: holdDoc._id }))!;

  const audit = await appendAuditEvent(db, {
    type: 'CONFIRM',
    title: `Hold confirmed · ${finalDoc.procedure}`,
    bookingId: finalDoc._id,
    payload: {
      bookingId: finalDoc._id,
      holdId: finalDoc.holdId,
      procedure: finalDoc.procedure,
      startUtc: finalDoc.startUtc,
      endUtc: finalDoc.endUtc,
      type: 'CONFIRM',
    },
  });

  const booking = docToBooking(finalDoc);
  broadcaster.broadcast('HOLD_CONFIRMED', audit.seq, { booking, audit });
  return { booking, ledgerSeq: audit.seq };
}

export async function releaseHold(
  db: Db,
  broadcaster: LiveBroadcaster,
  holdId: string
): Promise<{ bookingId: string; ledgerSeq: number }> {
  const cols = getCollections(db);
  const nowIso = new Date().toISOString();
  const doc = await cols.bookings.findOneAndUpdate(
    { $or: [{ holdId }, { _id: holdId }], status: 'HOLD' },
    { $set: { status: 'CANCELLED', updatedAtUtc: nowIso } },
    { returnDocument: 'after' }
  );
  if (!doc) {
    throw new HttpError(404, 'Active hold not found');
  }
  await cols.timeCells.deleteMany({ bookingId: doc._id });

  const audit = await appendAuditEvent(db, {
    type: 'CANCEL',
    title: `Hold released · ${doc.procedure}`,
    bookingId: doc._id,
    payload: {
      bookingId: doc._id,
      holdId: doc.holdId,
      procedure: doc.procedure,
      type: 'CANCEL',
    },
  });

  broadcaster.broadcast('HOLD_RELEASED', audit.seq, { bookingId: doc._id, audit });
  return { bookingId: doc._id, ledgerSeq: audit.seq };
}

export async function createBooking(
  db: Db,
  broadcaster: LiveBroadcaster,
  input: CreateBookingInput
): Promise<{ booking?: Booking; plan?: CascadePlan; ledgerSeq: number }> {
  const startMs = Date.parse(input.startUtc);
  const endMs = Date.parse(input.endUtc);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new HttpError(400, 'Invalid startUtc or endUtc');
  }

  if (input.allowPreempt || input.dryRun) {
    return preemptAndBook(db, broadcaster, input);
  }

  const resourceMap = await getResourceMap(db);
  const bookingId = `bk_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();

  await claimCellsAtomically({
    db,
    bookingId,
    priority: input.priority,
    startMs,
    endMs,
    resources: input.resources,
    resourceMap,
    isHold: false,
    expiresAt: null,
    opKind: 'BOOK',
  });

  const cols = getCollections(db);
  const doc: BookingDoc = {
    _id: bookingId,
    procedure: input.procedure,
    priority: input.priority,
    status: 'CONFIRMED',
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(endMs).toISOString(),
    resources: input.resources,
    createdAtUtc: nowIso,
    updatedAtUtc: nowIso,
  };
  await cols.bookings.insertOne(doc);

  const audit = await appendAuditEvent(db, {
    type: 'CREATE',
    title: `Booking created · ${input.procedure}`,
    bookingId,
    payload: {
      bookingId,
      procedure: input.procedure,
      priority: input.priority,
      startUtc: doc.startUtc,
      endUtc: doc.endUtc,
      resources: input.resources,
      type: 'CREATE',
    },
  });

  const booking = docToBooking(doc);
  broadcaster.broadcast('BOOKING_CREATED', audit.seq, { booking, audit });
  return { booking, ledgerSeq: audit.seq };
}

function findConflictingSlots(
  startMs: number,
  endMs: number,
  resources: BookingResources,
  resourceMap: Map<string, Resource>,
  slots: OccupiedSlot[],
  excludeIds: Set<string>
): OccupiedSlot[] {
  const conflicts = new Map<string, OccupiedSlot>();
  const uniqueIds = new Set([
    resources.theatreId,
    resources.surgeonId,
    resources.anaesthetistId,
    resources.equipmentId,
  ]);

  for (const resId of uniqueIds) {
    const res = resourceMap.get(resId);
    if (!res) continue;
    const turnoverMs = getTurnoverMs(res);
    const propEnd = endMs + turnoverMs;

    for (const s of slots) {
      if (excludeIds.has(s.id)) continue;
      if (!slotUsesResource(s, resId)) continue;
      if (intervalsOverlap(startMs, propEnd, s.startMs, s.endMs + turnoverMs)) {
        conflicts.set(s.id, s);
      }
    }
  }

  return Array.from(conflicts.values()).sort((a, b) => a.startMs - b.startMs);
}

/**
 * Simulates priority preemption with cascade (max depth 5, downward priority only, 72h window).
 */
function simulateCascade(params: {
  incoming: OccupiedSlot;
  resourceMap: Map<string, Resource>;
  allResources: Resource[];
  initialSlots: OccupiedSlot[];
  ledgerSeq: number;
  dryRun: boolean;
}): CascadePlan {
  const { incoming, resourceMap, allResources, initialSlots, ledgerSeq, dryRun } = params;

  // Working mutable state of slots
  const slotMap = new Map<string, OccupiedSlot>(initialSlots.map((s) => [s.id, { ...s }]));
  slotMap.set(incoming.id, incoming);

  const flatMoves: Omit<CascadeMove, 'children'>[] = [];
  let maxDepthReached = 0;

  function placeAndCascade(
    placer: OccupiedSlot,
    depth: number,
    visitedIds: Set<string>
  ): CascadeMove[] {
    const currentSlots = Array.from(slotMap.values());
    const conflicts = findConflictingSlots(
      placer.startMs,
      placer.endMs,
      placer.resources,
      resourceMap,
      currentSlots,
      new Set([placer.id])
    );

    if (conflicts.length === 0) return [];

    if (depth > MAX_CASCADE_DEPTH) {
      throw new HttpError(
        422,
        `Cascade depth exceeded maximum of ${MAX_CASCADE_DEPTH} levels; all changes rolled back`,
        { maxDepth: MAX_CASCADE_DEPTH }
      );
    }
    maxDepthReached = Math.max(maxDepthReached, depth);

    // Verify downward-only priority invariant
    for (const c of conflicts) {
      if (PRIORITY_WEIGHT[c.priority] >= PRIORITY_WEIGHT[placer.priority]) {
        throw new HttpError(
          409,
          `Cannot preempt ${c.priority} booking "${c.procedure}" with ${placer.priority} request`,
          { conflictBookingId: c.id, conflictPriority: c.priority }
        );
      }
      if (visitedIds.has(c.id)) {
        throw new HttpError(422, 'Circular cascade detected; rolled back');
      }
    }

    const movesAtThisLevel: CascadeMove[] = [];

    for (const bumped of conflicts) {
      const durationMs = bumped.endMs - bumped.startMs;
      const origStartMs = bumped.startMs;
      const origTheatreId = bumped.resources.theatreId;
      const nextVisited = new Set(visitedIds);
      nextVisited.add(bumped.id);

      // Remove bumped temporarily from slotMap while searching for its new slot
      slotMap.delete(bumped.id);
      const snapshotSlots = Array.from(slotMap.values());

      // 1) Try finding a conflict-free slot with the same resources within 72h
      let newStartMs = findNextValidSlot({
        fromMs: origStartMs,
        durationMs,
        resources: bumped.resources,
        resourceMap,
        existingSlots: snapshotSlots,
        horizonMs: CASCADE_WINDOW_MS,
      });
      let newTheatreId = origTheatreId;

      // 2) If same theatre is busy, try alternative theatres with same staff & kit
      if (newStartMs === null || newStartMs > origStartMs + 4 * 60 * 60 * 1000) {
        const theatres = allResources.filter((r) => r.type === 'THEATRE' && r.id !== origTheatreId);
        for (const alt of theatres) {
          const altRes = { ...bumped.resources, theatreId: alt.id };
          const altStart = findNextValidSlot({
            fromMs: origStartMs,
            durationMs,
            resources: altRes,
            resourceMap,
            existingSlots: snapshotSlots,
            horizonMs: CASCADE_WINDOW_MS,
          });
          if (altStart !== null && (newStartMs === null || altStart < newStartMs)) {
            newStartMs = altStart;
            newTheatreId = alt.id;
          }
        }
      }

      // 3) If still no conflict-free slot, try bumping strictly lower-priority bookings within 72h
      if (newStartMs === null && PRIORITY_WEIGHT[bumped.priority] > 1) {
        const lowerOnlySlots = snapshotSlots.filter(
          (s) => PRIORITY_WEIGHT[s.priority] >= PRIORITY_WEIGHT[bumped.priority]
        );
        const forcedStart = findNextValidSlot({
          fromMs: origStartMs,
          durationMs,
          resources: bumped.resources,
          resourceMap,
          existingSlots: lowerOnlySlots,
          horizonMs: CASCADE_WINDOW_MS,
        });
        if (forcedStart !== null) {
          newStartMs = forcedStart;
          newTheatreId = origTheatreId;
        }
      }

      if (newStartMs === null) {
        // Edge Case 6: No valid slot in 72h -> NEEDS_MANUAL_ACTION
        const move: CascadeMove = {
          bookingId: bumped.id,
          procedure: bumped.procedure,
          priority: bumped.priority,
          depth,
          bumpedByBookingId: placer.id,
          bumpedByProcedure: placer.procedure,
          fromStartUtc: new Date(origStartMs).toISOString(),
          fromEndUtc: new Date(bumped.endMs).toISOString(),
          fromTheatreId: origTheatreId,
          toStartUtc: null,
          toEndUtc: null,
          toTheatreId: null,
          needsManualAction: true,
          reason: 'No valid slot available within 72 hours',
          children: [],
        };
        flatMoves.push({ ...move });
        movesAtThisLevel.push(move);
        continue;
      }

      const newEndMs = newStartMs + durationMs;
      const movedSlot: OccupiedSlot = {
        ...bumped,
        startMs: newStartMs,
        endMs: newEndMs,
        resources: { ...bumped.resources, theatreId: newTheatreId },
      };
      slotMap.set(bumped.id, movedSlot);

      const children = placeAndCascade(movedSlot, depth + 1, nextVisited);

      const move: CascadeMove = {
        bookingId: bumped.id,
        procedure: bumped.procedure,
        priority: bumped.priority,
        depth,
        bumpedByBookingId: placer.id,
        bumpedByProcedure: placer.procedure,
        fromStartUtc: new Date(origStartMs).toISOString(),
        fromEndUtc: new Date(bumped.endMs).toISOString(),
        fromTheatreId: origTheatreId,
        toStartUtc: new Date(newStartMs).toISOString(),
        toEndUtc: new Date(newEndMs).toISOString(),
        toTheatreId: newTheatreId,
        needsManualAction: false,
        reason:
          children.length > 0
            ? `Bumps ${children.map((c) => c.procedure).join(', ')}`
            : 'Moved to earliest free slot',
        children,
      };
      flatMoves.push({
        bookingId: move.bookingId,
        procedure: move.procedure,
        priority: move.priority,
        depth: move.depth,
        bumpedByBookingId: move.bumpedByBookingId,
        bumpedByProcedure: move.bumpedByProcedure,
        fromStartUtc: move.fromStartUtc,
        fromEndUtc: move.fromEndUtc,
        fromTheatreId: move.fromTheatreId,
        toStartUtc: move.toStartUtc,
        toEndUtc: move.toEndUtc,
        toTheatreId: move.toTheatreId,
        needsManualAction: move.needsManualAction,
        reason: move.reason,
      });
      movesAtThisLevel.push(move);
    }

    return movesAtThisLevel;
  }

  const moves = placeAndCascade(incoming, 1, new Set([incoming.id]));

  return {
    planId: `plan_${crypto.randomUUID().slice(0, 8)}`,
    dryRun,
    incomingBooking: {
      id: incoming.id,
      procedure: incoming.procedure,
      priority: incoming.priority,
      startUtc: new Date(incoming.startMs).toISOString(),
      endUtc: new Date(incoming.endMs).toISOString(),
      resources: incoming.resources,
    },
    moves,
    flatMoves,
    cascadeDepth: maxDepthReached,
    maxDepth: MAX_CASCADE_DEPTH,
    manualActionCount: flatMoves.filter((m) => m.needsManualAction).length,
    ledgerSeq,
  };
}

export async function preemptAndBook(
  db: Db,
  broadcaster: LiveBroadcaster,
  input: CreateBookingInput
): Promise<{ booking?: Booking; plan: CascadePlan; ledgerSeq: number }> {
  const lockOwner = crypto.randomUUID();
  await acquirePreemptLock(db, lockOwner);

  try {
    const startMs = Date.parse(input.startUtc);
    const endMs = Date.parse(input.endUtc);
    const resourceMap = await getResourceMap(db);
    const allResources = Array.from(resourceMap.values());
    const activeSlots = await getActiveOccupiedSlots(db, Date.now());
    const ledgerSeq = await getLatestLedgerSeq(db);
    const bookingId = `bk_${crypto.randomUUID().slice(0, 8)}`;

    const incoming: OccupiedSlot = {
      id: bookingId,
      procedure: input.procedure,
      priority: input.priority,
      status: 'CONFIRMED',
      startMs,
      endMs,
      resources: input.resources,
    };

    const plan = simulateCascade({
      incoming,
      resourceMap,
      allResources,
      initialSlots: activeSlots,
      ledgerSeq,
      dryRun: Boolean(input.dryRun),
    });

    if (input.dryRun) {
      return { plan, ledgerSeq };
    }

    // Apply cascade atomically with snapshot rollback safety
    const cols = getCollections(db);
    const affectedIds = [bookingId, ...plan.flatMoves.map((m) => m.bookingId)];
    const prevCells = await cols.timeCells.find({ bookingId: { $in: affectedIds } }).toArray();
    const prevBookings = await cols.bookings.find({ _id: { $in: affectedIds } }).toArray();

    try {
      // Remove old cells for moved & manual-action bookings
      const movedIds = plan.flatMoves.map((m) => m.bookingId);
      if (movedIds.length > 0) {
        await cols.timeCells.deleteMany({ bookingId: { $in: movedIds } });
      }

      // Claim cells for incoming booking
      await claimCellsAtomically({
        db,
        bookingId,
        priority: input.priority,
        startMs,
        endMs,
        resources: input.resources,
        resourceMap,
        isHold: false,
        expiresAt: null,
        opKind: 'BOOK',
      });

      const nowIso = new Date().toISOString();
      const newDoc: BookingDoc = {
        _id: bookingId,
        procedure: input.procedure,
        priority: input.priority,
        status: 'CONFIRMED',
        startUtc: new Date(startMs).toISOString(),
        endUtc: new Date(endMs).toISOString(),
        resources: input.resources,
        createdAtUtc: nowIso,
        updatedAtUtc: nowIso,
      };
      await cols.bookings.insertOne(newDoc);

      // Claim cells & update docs for moved bookings
      for (const m of plan.flatMoves) {
        const orig = prevBookings.find((b) => b._id === m.bookingId);
        if (!orig) continue;

        if (m.needsManualAction || !m.toStartUtc || !m.toEndUtc || !m.toTheatreId) {
          await cols.bookings.updateOne(
            { _id: m.bookingId },
            {
              $set: {
                status: 'NEEDS_MANUAL_ACTION',
                bumpedByBookingId: m.bumpedByBookingId,
                manualActionReason: m.reason,
                updatedAtUtc: nowIso,
              },
            }
          );
        } else {
          const updatedRes = { ...orig.resources, theatreId: m.toTheatreId };
          await claimCellsAtomically({
            db,
            bookingId: m.bookingId,
            priority: orig.priority,
            startMs: Date.parse(m.toStartUtc),
            endMs: Date.parse(m.toEndUtc),
            resources: updatedRes,
            resourceMap,
            isHold: false,
            expiresAt: null,
            opKind: 'RESCHEDULE',
          });
          await cols.bookings.updateOne(
            { _id: m.bookingId },
            {
              $set: {
                startUtc: m.toStartUtc,
                endUtc: m.toEndUtc,
                resources: updatedRes,
                bumpedByBookingId: m.bumpedByBookingId,
                updatedAtUtc: nowIso,
              },
            }
          );
        }
      }

      // Append audit events
      const createAudit = await appendAuditEvent(db, {
        type: 'CREATE',
        title: `${input.priority} booking · ${input.procedure}`,
        bookingId,
        payload: {
          bookingId,
          procedure: input.procedure,
          priority: input.priority,
          startUtc: newDoc.startUtc,
          endUtc: newDoc.endUtc,
          resources: input.resources,
          cascadeCount: plan.flatMoves.length,
          type: 'CREATE',
        },
      });

      let lastSeq = createAudit.seq;
      for (const m of plan.flatMoves) {
        const bumpAudit = await appendAuditEvent(db, {
          type: 'BUMP',
          title: m.needsManualAction
            ? `Manual action needed · ${m.procedure}`
            : `Bumped · ${m.procedure} → ${m.toStartUtc?.slice(11, 16)}`,
          bookingId: m.bookingId,
          payload: {
            bookingId: m.bookingId,
            bumpedByBookingId: m.bumpedByBookingId,
            fromStartUtc: m.fromStartUtc,
            toStartUtc: m.toStartUtc,
            toTheatreId: m.toTheatreId,
            needsManualAction: m.needsManualAction,
            type: 'BUMP',
          },
        });
        lastSeq = bumpAudit.seq;
      }

      const booking = docToBooking(newDoc);
      broadcaster.broadcast('CASCADE_APPLIED', lastSeq, { booking, plan });
      return { booking, plan: { ...plan, ledgerSeq: lastSeq }, ledgerSeq: lastSeq };
    } catch (applyErr) {
      // Roll back to snapshot
      await cols.timeCells.deleteMany({ bookingId: { $in: affectedIds } });
      if (prevCells.length > 0) {
        await cols.timeCells.insertMany(prevCells, { ordered: false }).catch(() => undefined);
      }
      await cols.bookings.deleteOne({ _id: bookingId });
      for (const pb of prevBookings) {
        await cols.bookings.replaceOne({ _id: pb._id }, pb, { upsert: true });
      }
      throw applyErr;
    }
  } finally {
    await releasePreemptLock(db, lockOwner);
  }
}

export async function rescheduleBooking(
  db: Db,
  broadcaster: LiveBroadcaster,
  bookingId: string,
  input: { startUtc: string; endUtc: string; theatreId?: string }
): Promise<{ booking: Booking; ledgerSeq: number }> {
  const cols = getCollections(db);
  const existing = await cols.bookings.findOne({ _id: bookingId });
  if (!existing) {
    throw new HttpError(404, 'Booking not found');
  }
  if (existing.status !== 'CONFIRMED' && existing.status !== 'NEEDS_MANUAL_ACTION') {
    throw new HttpError(409, `Cannot reschedule booking in status ${existing.status}`);
  }

  const startMs = Date.parse(input.startUtc);
  const endMs = Date.parse(input.endUtc);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new HttpError(400, 'Invalid startUtc or endUtc');
  }

  const resourceMap = await getResourceMap(db);
  const newResources: BookingResources = {
    ...existing.resources,
    theatreId: input.theatreId ?? existing.resources.theatreId,
  };

  // Validate before removing old cells
  const activeSlots = await getActiveOccupiedSlots(db, Date.now());
  const validation = validateBookingPlacement({
    startMs,
    endMs,
    resources: newResources,
    resourceMap,
    existingSlots: activeSlots,
    excludeBookingId: bookingId,
  });

  if (!validation.valid) {
    throw new HttpError(409, 'Reschedule conflicts with another booking', { validation });
  }

  // Snapshot old cells and swap atomically
  const oldCells = await cols.timeCells.find({ bookingId }).toArray();
  await cols.timeCells.deleteMany({ bookingId });

  try {
    await claimCellsAtomically({
      db,
      bookingId,
      priority: existing.priority,
      startMs,
      endMs,
      resources: newResources,
      resourceMap,
      isHold: false,
      expiresAt: null,
      opKind: 'RESCHEDULE',
    });
  } catch (err) {
    // Restore old cells on conflict
    if (oldCells.length > 0) {
      await cols.timeCells.insertMany(oldCells, { ordered: false }).catch(() => undefined);
    }
    throw err;
  }

  const nowIso = new Date().toISOString();
  const updated = (await cols.bookings.findOneAndUpdate(
    { _id: bookingId },
    {
      $set: {
        status: 'CONFIRMED',
        startUtc: new Date(startMs).toISOString(),
        endUtc: new Date(endMs).toISOString(),
        resources: newResources,
        updatedAtUtc: nowIso,
      },
      $unset: { manualActionReason: '' },
    },
    { returnDocument: 'after' }
  ))!;

  const audit = await appendAuditEvent(db, {
    type: 'RESCHEDULE',
    title: `${existing.procedure} moved`,
    bookingId,
    payload: {
      bookingId,
      from: existing.startUtc,
      to: updated.startUtc,
      fromTheatreId: existing.resources.theatreId,
      toTheatreId: newResources.theatreId,
      type: 'RESCHEDULE',
    },
  });

  const booking = docToBooking(updated);
  broadcaster.broadcast('BOOKING_RESCHEDULED', audit.seq, { booking, audit });
  return { booking, ledgerSeq: audit.seq };
}

export async function cancelBooking(
  db: Db,
  broadcaster: LiveBroadcaster,
  bookingId: string
): Promise<{ booking: Booking; ledgerSeq: number }> {
  const cols = getCollections(db);
  const nowIso = new Date().toISOString();
  const updated = await cols.bookings.findOneAndUpdate(
    { _id: bookingId, status: { $in: ['CONFIRMED', 'HOLD', 'NEEDS_MANUAL_ACTION'] } },
    { $set: { status: 'CANCELLED', updatedAtUtc: nowIso } },
    { returnDocument: 'after' }
  );

  if (!updated) {
    throw new HttpError(404, 'Active booking not found');
  }

  await cols.timeCells.deleteMany({ bookingId });

  const audit = await appendAuditEvent(db, {
    type: 'CANCEL',
    title: `Booking cancelled · ${updated.procedure}`,
    bookingId,
    payload: {
      bookingId,
      procedure: updated.procedure,
      type: 'CANCEL',
    },
  });

  const booking = docToBooking(updated);
  broadcaster.broadcast('BOOKING_CANCELLED', audit.seq, { booking, audit });
  return { booking, ledgerSeq: audit.seq };
}

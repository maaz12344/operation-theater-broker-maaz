import { Collection, Db, MongoClient } from 'mongodb';
import { Resource } from '@theatre-broker/shared';

export interface TimeCellDoc {
  _id: string; // `${resourceId}|${cell}`
  resourceId: string;
  cell: number;
  bookingId: string;
  holdId?: string;
  kind: 'BOOKED' | 'TURNOVER' | 'HOLD';
  priority: string;
  expiresAt: Date | null;
}

export interface OperationDoc {
  _id: string;
  kind: 'BOOK' | 'HOLD' | 'CONFIRM' | 'RESCHEDULE' | 'CASCADE';
  status: 'PENDING' | 'COMMITTED' | 'ROLLED_BACK';
  bookingId: string;
  cellIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface BookingDoc {
  _id: string;
  procedure: string;
  priority: 'EMERGENCY' | 'URGENT' | 'ELECTIVE';
  status: 'HOLD' | 'CONFIRMED' | 'CANCELLED' | 'NEEDS_MANUAL_ACTION' | 'EXPIRED';
  startUtc: string;
  endUtc: string;
  resources: {
    theatreId: string;
    surgeonId: string;
    anaesthetistId: string;
    equipmentId: string;
  };
  holdId?: string;
  expiresAtUtc?: string;
  bumpedByBookingId?: string;
  manualActionReason?: string;
  createdAtUtc: string;
  updatedAtUtc: string;
}

export interface AuditEventDoc {
  _id: number; // seq
  seq: number;
  type: 'CREATE' | 'HOLD' | 'CONFIRM' | 'BUMP' | 'RESCHEDULE' | 'CANCEL';
  title: string;
  bookingId?: string;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
  createdAtUtc: string;
}

export interface AuditTailDoc {
  _id: string;
  seq: number;
  hash: string;
  signature?: string;
  publicKeyPem?: string;
  signedAtUtc?: string;
}

export interface LockDoc {
  _id: string;
  owner: string;
  expiresAt: Date;
}

export interface DbCollections {
  resources: Collection<Resource & { _id: string }>;
  bookings: Collection<BookingDoc>;
  timeCells: Collection<TimeCellDoc>;
  operations: Collection<OperationDoc>;
  auditEvents: Collection<AuditEventDoc>;
  auditMeta: Collection<AuditTailDoc>;
  locks: Collection<LockDoc>;
}

export function getCollections(db: Db): DbCollections {
  return {
    resources: db.collection<Resource & { _id: string }>('resources'),
    bookings: db.collection<BookingDoc>('bookings'),
    timeCells: db.collection<TimeCellDoc>('time_cells'),
    operations: db.collection<OperationDoc>('operations'),
    auditEvents: db.collection<AuditEventDoc>('audit_events'),
    auditMeta: db.collection<AuditTailDoc>('audit_meta'),
    locks: db.collection<LockDoc>('locks'),
  };
}

let memoryServer: { stop: () => Promise<boolean>; getUri: () => string } | null = null;

export async function connectToMongo(uriOverride?: string): Promise<{ client: MongoClient; db: Db }> {
  const uri = uriOverride || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/theatre_broker';
  const useMemory = process.env.USE_IN_MEMORY_DB === 'true';

  if (useMemory) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
    const client = new MongoClient(memoryServer.getUri());
    await client.connect();
    const db = client.db('theatre_broker');
    await ensureIndexes(db);
    return { client, db };
  }

  try {
    const timeoutMs = process.env.MONGO_URI ? 10000 : 3000;
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: timeoutMs });
    await client.connect();
    const db = client.db();
    await ensureIndexes(db);
    console.log('[db] Connected to MongoDB.');
    return { client, db };
  } catch (err) {
    if (process.env.ALLOW_MEMORY_FALLBACK !== 'false') {
      console.warn(
        '[db] MongoDB not reachable (' +
          (err instanceof Error ? err.message : String(err)) +
          '), starting standalone mongodb-memory-server...'
      );
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      memoryServer = await MongoMemoryServer.create();
      const client = new MongoClient(memoryServer.getUri());
      await client.connect();
      const db = client.db('theatre_broker');
      await ensureIndexes(db);
      return { client, db };
    }
    throw err;
  }
}

export async function closeMongo(client: MongoClient): Promise<void> {
  await client.close();
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
}

export async function ensureIndexes(db: Db): Promise<void> {
  const cols = getCollections(db);
  await Promise.all([
    cols.timeCells.createIndex({ bookingId: 1 }),
    cols.timeCells.createIndex({ holdId: 1 }),
    cols.timeCells.createIndex({ resourceId: 1, cell: 1 }),
    cols.timeCells.createIndex({ expiresAt: 1 }),
    cols.bookings.createIndex({ status: 1, startUtc: 1 }),
    cols.operations.createIndex({ status: 1, createdAt: 1 }),
    cols.auditEvents.createIndex({ seq: 1 }, { unique: true }),
  ]);
}

/**
 * Step 5 of the 5-step Saga: Recover any PENDING operations older than 60s
 * on startup without requiring MongoDB multi-document transactions.
 */
export async function recoverPendingOperations(db: Db): Promise<number> {
  const cols = getCollections(db);
  const cutoff = new Date(Date.now() - 60_000);
  const staleOps = await cols.operations
    .find({ status: 'PENDING', createdAt: { $lt: cutoff } })
    .toArray();

  for (const op of staleOps) {
    if (op.kind === 'BOOK' || op.kind === 'HOLD') {
      await cols.timeCells.deleteMany({ bookingId: op.bookingId });
      await cols.bookings.deleteOne({ _id: op.bookingId, status: { $ne: 'CONFIRMED' } });
    }
    await cols.operations.updateOne(
      { _id: op._id },
      { $set: { status: 'ROLLED_BACK', updatedAt: new Date() } }
    );
  }
  return staleOps.length;
}

import crypto from 'node:crypto';
import { Db } from 'mongodb';
import {
  AuditEvent,
  AuditEventType,
  AuditVerifyResult,
  canonicalStringify,
} from '@theatre-broker/shared';
import { AuditEventDoc, getCollections } from './db';

export const GENESIS_HASH = '0'.repeat(64);

// Ephemeral or env-configured Ed25519 keypair for signed checkpoints
const ed25519Keys = crypto.generateKeyPairSync('ed25519');
const PUBLIC_KEY_PEM = ed25519Keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

export function computeEventHash(prevHash: string, payload: Record<string, unknown>): string {
  const canonical = canonicalStringify(payload);
  return crypto.createHash('sha256').update(prevHash + canonical).digest('hex');
}

function signCheckpoint(seq: number, hash: string): string {
  const message = Buffer.from(`${seq}:${hash}`, 'utf8');
  return crypto.sign(null, message, ed25519Keys.privateKey).toString('hex');
}

function verifyCheckpointSignature(seq: number, hash: string, signatureHex: string, publicKeyPem: string): boolean {
  try {
    const message = Buffer.from(`${seq}:${hash}`, 'utf8');
    return crypto.verify(null, message, publicKeyPem, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

// In-process tail mutex to avoid unnecessary CAS retries under high local concurrency
const dbAppendQueues = new WeakMap<Db, Promise<unknown>>();

export async function appendAuditEvent(
  db: Db,
  input: {
    type: AuditEventType;
    title: string;
    bookingId?: string;
    payload: Record<string, unknown>;
  }
): Promise<AuditEvent> {
  const prevQueue = dbAppendQueues.get(db) ?? Promise.resolve();
  const nextPromise = prevQueue
    .catch(() => undefined)
    .then(() => appendAuditEventInternal(db, input));
  dbAppendQueues.set(db, nextPromise);
  return nextPromise;
}

async function appendAuditEventInternal(
  db: Db,
  input: {
    type: AuditEventType;
    title: string;
    bookingId?: string;
    payload: Record<string, unknown>;
  }
): Promise<AuditEvent> {
  const cols = getCollections(db);

  // Ensure tail doc exists
  await cols.auditMeta.updateOne(
    { _id: 'tail' },
    { $setOnInsert: { seq: 0, hash: GENESIS_HASH } },
    { upsert: true }
  );

  const createdAtUtc = new Date().toISOString();

  // CAS retry loop on audit_meta tail so chains never fork even across multiple processes
  for (let attempt = 0; attempt < 25; attempt++) {
    const tail = await cols.auditMeta.findOne({ _id: 'tail' });
    const currentSeq = tail?.seq ?? 0;
    const prevHash = tail?.hash ?? GENESIS_HASH;
    const nextSeq = currentSeq + 1;

    const hash = computeEventHash(prevHash, input.payload);
    const signedAtUtc = createdAtUtc;
    const signature = signCheckpoint(nextSeq, hash);

    const updated = await cols.auditMeta.findOneAndUpdate(
      { _id: 'tail', seq: currentSeq },
      {
        $set: {
          seq: nextSeq,
          hash,
          signature,
          publicKeyPem: PUBLIC_KEY_PEM,
          signedAtUtc,
        },
      },
      { returnDocument: 'before' }
    );

    if (!updated) {
      continue; // Lost CAS race, retry
    }

    const doc: AuditEventDoc = {
      _id: nextSeq,
      seq: nextSeq,
      type: input.type,
      title: input.title,
      bookingId: input.bookingId,
      payload: input.payload,
      prevHash,
      hash,
      createdAtUtc,
    };

    await cols.auditEvents.insertOne(doc);

    return {
      seq: doc.seq,
      type: doc.type,
      title: doc.title,
      bookingId: doc.bookingId,
      payload: doc.payload,
      prevHash: doc.prevHash,
      hash: doc.hash,
      createdAtUtc: doc.createdAtUtc,
    };
  }

  throw new Error('Failed to append audit event after CAS retries');
}

export async function getAuditEvents(db: Db, limit = 200): Promise<AuditEvent[]> {
  const cols = getCollections(db);
  const docs = await cols.auditEvents.find().sort({ seq: -1 }).limit(limit).toArray();
  return docs.map((d) => ({
    seq: d.seq,
    type: d.type,
    title: d.title,
    bookingId: d.bookingId,
    payload: d.payload,
    prevHash: d.prevHash,
    hash: d.hash,
    createdAtUtc: d.createdAtUtc,
  }));
}

export async function getLatestLedgerSeq(db: Db): Promise<number> {
  const cols = getCollections(db);
  const tail = await cols.auditMeta.findOne({ _id: 'tail' });
  return tail?.seq ?? 0;
}

export async function verifyAuditChain(db: Db): Promise<AuditVerifyResult> {
  const cols = getCollections(db);
  const events = await cols.auditEvents.find().sort({ seq: 1 }).toArray();
  const tail = await cols.auditMeta.findOne({ _id: 'tail' });

  let expectedPrevHash = GENESIS_HASH;
  let verifiedCount = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const expectedSeq = i + 1;

    if (ev.seq !== expectedSeq) {
      return {
        valid: false,
        totalEvents: events.length,
        verifiedCount,
        firstBrokenSeq: expectedSeq,
        reason: `Sequence gap or mismatch: expected #${expectedSeq}, found #${ev.seq}`,
      };
    }

    if (ev.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        totalEvents: events.length,
        verifiedCount,
        firstBrokenSeq: ev.seq,
        reason: `prevHash mismatch at #${ev.seq}`,
        storedHash: ev.hash,
        recomputedHash: computeEventHash(expectedPrevHash, ev.payload),
      };
    }

    const recomputed = computeEventHash(ev.prevHash, ev.payload);
    if (ev.hash !== recomputed) {
      return {
        valid: false,
        totalEvents: events.length,
        verifiedCount,
        firstBrokenSeq: ev.seq,
        reason: 'Stored hash does not match recomputed SHA-256(prevHash + canonical payload)',
        storedHash: ev.hash,
        recomputedHash: recomputed,
      };
    }

    expectedPrevHash = ev.hash;
    verifiedCount++;
  }

  let checkpoint: AuditVerifyResult['checkpoint'];
  if (tail && tail.seq > 0 && tail.signature && tail.publicKeyPem) {
    const sigValid = verifyCheckpointSignature(
      tail.seq,
      tail.hash,
      tail.signature,
      tail.publicKeyPem
    );
    const tailMatchesEvents =
      events.length === tail.seq &&
      (events.length === 0 || events[events.length - 1].hash === tail.hash);

    checkpoint = {
      headSeq: tail.seq,
      headHash: tail.hash,
      signatureValid: sigValid && tailMatchesEvents,
      signedAtUtc: tail.signedAtUtc ?? new Date().toISOString(),
    };

    if (!tailMatchesEvents) {
      return {
        valid: false,
        totalEvents: events.length,
        verifiedCount,
        firstBrokenSeq: events.length + 1,
        reason: `Signed checkpoint expects head #${tail.seq}, but ledger only has ${events.length} events (tail truncation detected)`,
        checkpoint,
      };
    }
  }

  return {
    valid: true,
    totalEvents: events.length,
    verifiedCount,
    firstBrokenSeq: null,
    reason: null,
    checkpoint,
  };
}

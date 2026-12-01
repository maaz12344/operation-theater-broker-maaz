import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { Db } from 'mongodb';
import { getAuditEvents, getLatestLedgerSeq, verifyAuditChain } from './audit';
import {
  cancelBooking,
  confirmHold,
  createBooking,
  createHold,
  docToBooking,
  HttpError,
  releaseHold,
  rescheduleBooking,
} from './broker';
import { getCollections } from './db';
import { seedDatabase } from './seed';
import { LiveBroadcaster } from './ws';

export function createApp(db: Db, broadcaster: LiveBroadcaster): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json());

  const router = express.Router();
  const cols = getCollections(db);

  const asyncHandler =
    (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction) => {
      fn(req, res, next).catch(next);
    };

  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const ledgerSeq = await getLatestLedgerSeq(db);
      res.json({ ok: true, ledgerSeq, timeUtc: new Date().toISOString() });
    })
  );

  router.get(
    '/resources',
    asyncHandler(async (_req, res) => {
      const docs = await cols.resources.find().toArray();
      res.json(docs.map(({ _id, ...rest }) => rest));
    })
  );

  router.get(
    '/bookings',
    asyncHandler(async (req, res) => {
      const nowIso = new Date().toISOString();
      // Auto-expire stale holds in query view (cells are also lazily swept on collision)
      await cols.bookings.updateMany(
        { status: 'HOLD', expiresAtUtc: { $lte: nowIso } },
        { $set: { status: 'EXPIRED', updatedAtUtc: nowIso } }
      );

      const query: Record<string, unknown> = {
        status: { $in: ['CONFIRMED', 'HOLD', 'NEEDS_MANUAL_ACTION'] },
      };
      if (typeof req.query.from === 'string' && typeof req.query.to === 'string') {
        query.startUtc = { $lt: req.query.to };
        query.endUtc = { $gt: req.query.from };
      }

      const docs = await cols.bookings.find(query).sort({ startUtc: 1 }).toArray();
      const ledgerSeq = await getLatestLedgerSeq(db);
      res.json({
        bookings: docs.map(docToBooking),
        ledgerSeq,
      });
    })
  );

  router.post(
    '/bookings',
    asyncHandler(async (req, res) => {
      const dryRun =
        req.query.dryRun === 'true' || Boolean(req.body?.dryRun);
      const allowPreempt =
        req.query.allowPreempt === 'true' || Boolean(req.body?.allowPreempt);

      const result = await createBooking(db, broadcaster, {
        procedure: req.body.procedure,
        priority: req.body.priority,
        startUtc: req.body.startUtc,
        endUtc: req.body.endUtc,
        resources: req.body.resources,
        allowPreempt,
        dryRun,
      });

      res.status(dryRun ? 200 : 201).json(result);
    })
  );

  router.patch(
    '/bookings/:id/reschedule',
    asyncHandler(async (req, res) => {
      const result = await rescheduleBooking(db, broadcaster, String(req.params.id), {
        startUtc: req.body.startUtc,
        endUtc: req.body.endUtc,
        theatreId: req.body.theatreId,
      });
      res.json(result);
    })
  );

  router.post(
    '/bookings/:id/cancel',
    asyncHandler(async (req, res) => {
      const result = await cancelBooking(db, broadcaster, String(req.params.id));
      res.json(result);
    })
  );

  router.post(
    '/holds',
    asyncHandler(async (req, res) => {
      const result = await createHold(db, broadcaster, {
        procedure: req.body.procedure,
        priority: req.body.priority ?? 'ELECTIVE',
        startUtc: req.body.startUtc,
        endUtc: req.body.endUtc,
        resources: req.body.resources,
      });
      res.status(201).json(result);
    })
  );

  router.post(
    '/holds/:id/confirm',
    asyncHandler(async (req, res) => {
      const result = await confirmHold(db, broadcaster, String(req.params.id));
      res.json(result);
    })
  );

  router.delete(
    '/holds/:id',
    asyncHandler(async (req, res) => {
      const result = await releaseHold(db, broadcaster, String(req.params.id));
      res.json(result);
    })
  );

  router.get(
    '/time-cells',
    asyncHandler(async (req, res) => {
      const fromCell = Number(req.query.fromCell ?? 0);
      const toCell = Number(req.query.toCell ?? Number.MAX_SAFE_INTEGER);
      const filter: Record<string, unknown> = {};
      if (Number.isFinite(fromCell) && Number.isFinite(toCell) && req.query.fromCell !== undefined) {
        filter.cell = { $gte: fromCell, $lt: toCell };
      }
      const cells = await cols.timeCells.find(filter).limit(2000).toArray();
      res.json({ cells });
    })
  );

  router.get(
    '/audit',
    asyncHandler(async (req, res) => {
      const limit = Math.min(Number(req.query.limit ?? 200), 1000);
      const events = await getAuditEvents(db, limit);
      const ledgerSeq = await getLatestLedgerSeq(db);
      res.json({ events, ledgerSeq });
    })
  );

  router.get(
    '/audit/verify',
    asyncHandler(async (_req, res) => {
      const result = await verifyAuditChain(db);
      res.json(result);
    })
  );

  // Demo helper to test tamper detection
  router.post(
    '/audit/tamper-demo',
    asyncHandler(async (req, res) => {
      const seq = Number(req.body?.seq);
      const target = Number.isFinite(seq)
        ? await cols.auditEvents.findOne({ seq })
        : await cols.auditEvents.findOne({}, { sort: { seq: -1 } });
      if (!target) {
        res.status(404).json({ error: 'No audit event found to tamper' });
        return;
      }
      await cols.auditEvents.updateOne(
        { _id: target._id },
        { $set: { 'payload.tamperedNote': 'MODIFIED_OUT_OF_BAND' } }
      );
      res.json({ tamperedSeq: target.seq });
    })
  );

  router.post(
    '/seed',
    asyncHandler(async (_req, res) => {
      const result = await seedDatabase(db, true);
      const ledgerSeq = await getLatestLedgerSeq(db);
      broadcaster.broadcast('SEED_RESET', ledgerSeq, result);
      res.json({ ...result, ledgerSeq });
    })
  );

  app.use('/api', router);
  app.use('/', router);

  // Serve Angular production build if present
  const distDir = path.resolve(__dirname, '../../frontend/dist/frontend/browser');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        return next();
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({
        error: err.message,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    console.error('[api] Unhandled error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

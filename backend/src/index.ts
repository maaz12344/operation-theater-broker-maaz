import dotenv from 'dotenv';
import path from 'node:path';
import http from 'node:http';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config();

import { createApp } from './app';
import { connectToMongo, getCollections, recoverPendingOperations } from './db';
import { ensureResourcesSeeded, seedDatabase } from './seed';
import { LiveBroadcaster } from './ws';

async function main() {
  const port = Number(process.env.PORT ?? 3000);
  const { db } = await connectToMongo();
  const recovered = await recoverPendingOperations(db);
  if (recovered > 0) {
    console.log(`[startup] Recovered ${recovered} stale pending operations`);
  }

  await ensureResourcesSeeded(db);
  const cols = getCollections(db);
  const bookingCount = await cols.bookings.countDocuments();
  if (bookingCount === 0) {
    console.log('[startup] Database empty — seeding realistic hospital week...');
    const seeded = await seedDatabase(db, false);
    console.log(`[startup] Seeded ${seeded.bookingsCreated} bookings/holds.`);
  }

  const broadcaster = new LiveBroadcaster();
  const app = createApp(db, broadcaster);
  const server = http.createServer(app);
  broadcaster.attach(server);

  server.listen(port, '0.0.0.0', () => {
    console.log(`[server] Theatre Broker API + WS listening on http://0.0.0.0:${port}`);
  });
}

main().catch((err) => {
  console.error('[startup] Fatal error:', err);
  process.exit(1);
});

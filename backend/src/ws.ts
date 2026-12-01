import { Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export interface WsMessage {
  event: string;
  ledgerSeq: number;
  data: unknown;
  timestampUtc: string;
}

export class LiveBroadcaster {
  private wss: WebSocketServer | null = null;

  attach(server: HttpServer): void {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({
          event: 'CONNECTED',
          ledgerSeq: 0,
          data: { ok: true },
          timestampUtc: new Date().toISOString(),
        })
      );
    });
  }

  broadcast(event: string, ledgerSeq: number, data: unknown): void {
    if (!this.wss) return;
    const msg: WsMessage = {
      event,
      ledgerSeq,
      data,
      timestampUtc: new Date().toISOString(),
    };
    const raw = JSON.stringify(msg);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  }

  close(): void {
    this.wss?.close();
    this.wss = null;
  }
}

import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import {
  AuditEvent,
  AuditVerifyResult,
  Booking,
  BookingResources,
  CascadePlan,
  OccupiedSlot,
  Priority,
  Resource,
  bookingToOccupiedSlot,
  isSlotActive,
} from '@theatre-broker/shared';

export interface TimeCellRecord {
  _id: string;
  resourceId: string;
  cell: number;
  bookingId: string;
  holdId?: string;
  kind: 'BOOKED' | 'TURNOVER' | 'HOLD';
  priority: string;
  expiresAt: string | null;
}

@Injectable({ providedIn: 'root' })
export class BrokerStateService implements OnDestroy {
  private readonly http = inject(HttpClient);

  readonly resources = signal<Resource[]>([]);
  readonly bookings = signal<Booking[]>([]);
  readonly auditEvents = signal<AuditEvent[]>([]);
  readonly ledgerSeq = signal<number>(0);
  readonly wsConnected = signal<boolean>(false);
  readonly loading = signal<boolean>(true);
  readonly nowMs = signal<number>(Date.now());
  readonly recentlyMovedIds = signal<Set<string>>(new Set());

  readonly resourceMap = computed(() => {
    const map = new Map<string, Resource>();
    for (const r of this.resources()) {
      map.set(r.id, r);
    }
    return map;
  });

  readonly activeSlots = computed<OccupiedSlot[]>(() => {
    const now = this.nowMs();
    return this.bookings()
      .map(bookingToOccupiedSlot)
      .filter((s) => isSlotActive(s, now));
  });

  readonly activeHold = computed<Booking | null>(() => {
    const now = this.nowMs();
    const holds = this.bookings()
      .filter(
        (b) =>
          b.status === 'HOLD' &&
          (!b.expiresAtUtc || Date.parse(b.expiresAtUtc) > now)
      )
      .sort((a, b) => Date.parse(a.createdAtUtc) - Date.parse(b.createdAtUtc));
    return holds[0] ?? null;
  });

  readonly manualActionBookings = computed<Booking[]>(() =>
    this.bookings().filter((b) => b.status === 'NEEDS_MANUAL_ACTION')
  );

  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  constructor() {
    this.tickTimer = setInterval(() => {
      this.nowMs.set(Date.now());
    }, 1000);
    void this.init();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  async init(): Promise<void> {
    await this.refreshAll();
    this.connectWs();
  }

  async refreshAll(): Promise<void> {
    try {
      const [resources, bookingsRes, auditRes] = await Promise.all([
        firstValueFrom(this.http.get<Resource[]>('/api/resources')),
        firstValueFrom(
          this.http.get<{ bookings: Booking[]; ledgerSeq: number }>('/api/bookings')
        ),
        firstValueFrom(
          this.http.get<{ events: AuditEvent[]; ledgerSeq: number }>(
            '/api/audit?limit=200'
          )
        ),
      ]);
      this.resources.set(resources);
      this.bookings.set(bookingsRes.bookings);
      this.auditEvents.set(auditRes.events);
      this.ledgerSeq.set(Math.max(bookingsRes.ledgerSeq, auditRes.ledgerSeq));
    } finally {
      this.loading.set(false);
    }
  }

  private connectWs(): void {
    if (this.destroyed || typeof window === 'undefined') return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        this.wsConnected.set(true);
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as {
            event: string;
            ledgerSeq: number;
            data: Record<string, unknown>;
          };
          if (msg.ledgerSeq > 0) {
            this.ledgerSeq.set(msg.ledgerSeq);
          }
          if (msg.event === 'CASCADE_APPLIED') {
            const plan = msg.data?.['plan'] as CascadePlan | undefined;
            if (plan?.flatMoves?.length) {
              const moved = new Set(plan.flatMoves.map((m) => m.bookingId));
              this.recentlyMovedIds.set(moved);
              setTimeout(() => this.recentlyMovedIds.set(new Set()), 2200);
            }
          } else if (msg.event === 'BOOKING_RESCHEDULED') {
            const booking = msg.data?.['booking'] as Booking | undefined;
            if (booking) {
              this.recentlyMovedIds.set(new Set([booking.id]));
              setTimeout(() => this.recentlyMovedIds.set(new Set()), 1600);
            }
          }
          if (msg.event !== 'CONNECTED') {
            void this.refreshAll();
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        this.wsConnected.set(false);
        if (!this.destroyed) {
          this.reconnectTimer = setTimeout(() => this.connectWs(), 2000);
        }
      };

      ws.onerror = () => {
        this.wsConnected.set(false);
      };
    } catch {
      this.wsConnected.set(false);
    }
  }

  async createBooking(input: {
    procedure: string;
    priority: Priority;
    startUtc: string;
    endUtc: string;
    resources: BookingResources;
    allowPreempt?: boolean;
  }): Promise<{ booking?: Booking; plan?: CascadePlan; ledgerSeq: number }> {
    const res = await firstValueFrom(
      this.http.post<{ booking?: Booking; plan?: CascadePlan; ledgerSeq: number }>(
        '/api/bookings',
        input
      )
    );
    await this.refreshAll();
    return res;
  }

  async dryRunEmergency(input: {
    procedure: string;
    priority: Priority;
    startUtc: string;
    endUtc: string;
    resources: BookingResources;
  }): Promise<{ plan: CascadePlan; ledgerSeq: number }> {
    return firstValueFrom(
      this.http.post<{ plan: CascadePlan; ledgerSeq: number }>(
        '/api/bookings?dryRun=true',
        { ...input, dryRun: true, allowPreempt: true }
      )
    );
  }

  async rescheduleBooking(
    bookingId: string,
    input: { startUtc: string; endUtc: string; theatreId?: string }
  ): Promise<{ booking: Booking; ledgerSeq: number }> {
    const res = await firstValueFrom(
      this.http.patch<{ booking: Booking; ledgerSeq: number }>(
        `/api/bookings/${encodeURIComponent(bookingId)}/reschedule`,
        input
      )
    );
    this.recentlyMovedIds.set(new Set([bookingId]));
    setTimeout(() => this.recentlyMovedIds.set(new Set()), 1600);
    await this.refreshAll();
    return res;
  }

  async cancelBooking(
    bookingId: string
  ): Promise<{ booking: Booking; ledgerSeq: number }> {
    const res = await firstValueFrom(
      this.http.post<{ booking: Booking; ledgerSeq: number }>(
        `/api/bookings/${encodeURIComponent(bookingId)}/cancel`,
        {}
      )
    );
    await this.refreshAll();
    return res;
  }

  async createHold(input: {
    procedure: string;
    priority: Priority;
    startUtc: string;
    endUtc: string;
    resources: BookingResources;
  }): Promise<{ booking: Booking; ledgerSeq: number }> {
    const res = await firstValueFrom(
      this.http.post<{ booking: Booking; ledgerSeq: number }>('/api/holds', input)
    );
    await this.refreshAll();
    return res;
  }

  async confirmHold(
    holdId: string
  ): Promise<{ booking: Booking; ledgerSeq: number }> {
    const res = await firstValueFrom(
      this.http.post<{ booking: Booking; ledgerSeq: number }>(
        `/api/holds/${encodeURIComponent(holdId)}/confirm`,
        {}
      )
    );
    await this.refreshAll();
    return res;
  }

  async releaseHold(
    holdId: string
  ): Promise<{ bookingId: string; ledgerSeq: number }> {
    const res = await firstValueFrom(
      this.http.delete<{ bookingId: string; ledgerSeq: number }>(
        `/api/holds/${encodeURIComponent(holdId)}`
      )
    );
    await this.refreshAll();
    return res;
  }

  async getTimeCells(
    fromCell?: number,
    toCell?: number
  ): Promise<TimeCellRecord[]> {
    const qs =
      fromCell !== undefined && toCell !== undefined
        ? `?fromCell=${fromCell}&toCell=${toCell}`
        : '';
    const res = await firstValueFrom(
      this.http.get<{ cells: TimeCellRecord[] }>(`/api/time-cells${qs}`)
    );
    return res.cells;
  }

  async verifyAuditChain(): Promise<AuditVerifyResult> {
    return firstValueFrom(
      this.http.get<AuditVerifyResult>('/api/audit/verify')
    );
  }

  async tamperDemo(seq?: number): Promise<{ tamperedSeq: number }> {
    const res = await firstValueFrom(
      this.http.post<{ tamperedSeq: number }>('/api/audit/tamper-demo', { seq })
    );
    await this.refreshAll();
    return res;
  }

  async reseedDatabase(): Promise<{ bookingsCreated: number; ledgerSeq: number }> {
    const res = await firstValueFrom(
      this.http.post<{ bookingsCreated: number; ledgerSeq: number }>(
        '/api/seed',
        {}
      )
    );
    await this.refreshAll();
    return res;
  }
}

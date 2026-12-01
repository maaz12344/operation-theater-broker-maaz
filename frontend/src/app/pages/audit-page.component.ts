import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  AuditEvent,
  AuditVerifyResult,
  HOSPITAL_TIMEZONE,
  canonicalStringify,
  formatTimeHHMM,
} from '@theatre-broker/shared';
import { BrokerStateService } from '../services/broker-state.service';

@Component({
  selector: 'app-audit-page',
  standalone: true,
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="audit-layout">
      <!-- LEFT: HASH-CHAINED LEDGER -->
      <section class="card ledger-card">
        <div class="ledger-head">
          <h1 class="page-title">Audit ledger</h1>
          <div class="ledger-actions">
            <button
              type="button"
              class="btn btn-outline btn-sm"
              (click)="exportForAuditor()"
            >
              Export for auditor
            </button>
            <button
              type="button"
              class="btn btn-outline btn-sm"
              [disabled]="verifying()"
              (click)="simulateTamper()"
              title="Out-of-band DB mutation to demonstrate tamper detection"
            >
              Simulate tamper
            </button>
            <button
              type="button"
              class="btn btn-teal btn-sm"
              [disabled]="verifying()"
              (click)="verifyChain()"
            >
              {{ verifying() ? 'Verifying...' : 'Verify chain' }}
            </button>
          </div>
        </div>

        @if (verifyResult(); as vr) {
          @if (vr.valid) {
            <div class="banner-ok">
              <span class="banner-icon">✓</span>
              <div>
                <strong>Chain verified · {{ vr.verifiedCount.toLocaleString() }} events intact</strong>
                <div class="banner-sub">
                  Every event matches SHA-256(prevHash + canonical payload) and signed checkpoint is valid.
                </div>
              </div>
            </div>
          } @else {
            <div class="banner-bad">
              <span class="banner-icon">✕</span>
              <div>
                <strong>Chain broken at event #{{ vr.firstBrokenSeq?.toLocaleString() }}</strong>
                <div class="banner-sub">
                  {{ vr.verifiedCount.toLocaleString() }} events verified ·
                  {{ vr.totalEvents - vr.verifiedCount }} events after the break can't be trusted
                </div>
              </div>
            </div>
          }
        }

        <div class="events-list">
          @for (ev of orderedEvents(); track ev.seq) {
            @let status = eventStatus(ev);
            <button
              type="button"
              class="event-row"
              [class.ev-broken]="status === 'BROKEN'"
              [class.ev-untrusted]="status === 'UNTRUSTED'"
              [class.ev-selected]="selectedEvent()?.seq === ev.seq"
              (click)="selectEvent(ev)"
            >
              <span
                class="ev-circle"
                [class.circ-ok]="status === 'OK'"
                [class.circ-bad]="status === 'BROKEN'"
                [class.circ-unk]="status === 'UNTRUSTED'"
              >
                {{ status === 'OK' ? '✓' : status === 'BROKEN' ? '✕' : '?' }}
              </span>

              <div class="ev-body">
                <div class="ev-top">
                  <div class="ev-title-group">
                    <span class="ev-seq tabular">#{{ ev.seq.toLocaleString() }}</span>
                    <span class="type-pill" [class]="'type-' + ev.type.toLowerCase()">
                      {{ ev.type }}
                    </span>
                    <span class="ev-title">{{ ev.title }}</span>
                  </div>
                  <span class="ev-time tabular">{{ formatTime(ev.createdAtUtc) }}</span>
                </div>

                <div class="ev-hashes mono">
                  prev {{ shortHash(ev.prevHash) }} → hash {{ shortHash(ev.hash) }}
                </div>

                @if (status === 'BROKEN') {
                  <div class="ev-warn-text">Stored hash doesn't match the recomputed hash</div>
                } @else if (status === 'UNTRUSTED') {
                  <div class="ev-muted-text">Can't be trusted: it depends on an earlier broken event</div>
                }
              </div>
            </button>
          } @empty {
            <div class="empty-muted">No audit events recorded yet.</div>
          }
        </div>
      </section>

      <!-- RIGHT: EVENT HASH INSPECTOR + SIGNED CHECKPOINT -->
      <aside class="right-col">
        @if (selectedEvent(); as ev) {
          <div class="card side-card">
            <h2 class="side-title">
              Event #{{ ev.seq.toLocaleString() }} ·
              {{ eventStatus(ev) === 'BROKEN' ? 'what went wrong' : 'hash verification' }}
            </h2>

            <div class="field-caption">Payload as stored</div>
            <pre class="payload-box mono">{{ canonicalPayload(ev) }}</pre>

            <div class="field-caption" style="margin-top: 12px">Hash check</div>
            <div class="hash-row">
              <span>Stored</span>
              <span class="mono">{{ shortHash(ev.hash) }}</span>
            </div>
            <div class="hash-row">
              <span>Recomputed from payload</span>
              <span
                class="mono"
                [class.hash-bad]="recomputedHash() !== null && recomputedHash() !== ev.hash"
                [class.hash-ok]="recomputedHash() === ev.hash"
              >
                {{ recomputedHash() ? shortHash(recomputedHash()!) : '...' }}
              </span>
            </div>

            <div class="formula-note">
              hash = SHA-256( previous hash + canonical payload )
              @if (recomputedHash() !== null && recomputedHash() !== ev.hash) {
                <div class="tamper-note">The payload was changed after the event was written.</div>
              }
            </div>
          </div>
        }

        @if (verifyResult()?.checkpoint; as cp) {
          <div class="card side-card">
            <h2 class="side-title">Signed checkpoint</h2>

            <div class="cp-row">
              <span>Head event</span>
              <strong class="tabular">#{{ cp.headSeq.toLocaleString() }}</strong>
            </div>
            <div class="cp-row">
              <span>Head hash</span>
              <span class="mono">{{ shortHash(cp.headHash) }}</span>
            </div>
            <div class="cp-row">
              <span>Signature (Ed25519)</span>
              <strong [class.sig-ok]="cp.signatureValid" [class.sig-bad]="!cp.signatureValid">
                {{ cp.signatureValid ? 'Valid' : 'Invalid' }}
              </strong>
            </div>
            <div class="cp-row">
              <span>Signed</span>
              <span class="tabular">{{ formatTime(cp.signedAtUtc) }}</span>
            </div>

            <p class="cp-desc">
              Checkpoints catch events deleted from the end of the chain, which hash links alone can't detect.
            </p>
          </div>
        }
      </aside>
    </div>
  `,
  styles: [
    `
      .audit-layout {
        display: grid;
        grid-template-columns: minmax(0, 1.55fr) 360px;
        gap: 18px;
        align-items: start;
      }

      @media (max-width: 1024px) {
        .audit-layout {
          grid-template-columns: 1fr;
        }
      }

      .ledger-card {
        padding: 18px 20px;
      }

      .ledger-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 10px;
        margin-bottom: 14px;
      }

      .page-title {
        margin: 0;
        font-size: 17.5px;
        font-weight: 700;
      }

      .ledger-actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }

      .btn-sm {
        padding: 6px 12px;
        font-size: 12px;
      }

      .banner-ok,
      .banner-bad {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        border-radius: 9px;
        padding: 12px 14px;
        margin-bottom: 14px;
        color: #fff;
      }

      .banner-ok {
        background: #15803d;
      }
      .banner-bad {
        background: var(--emergency);
      }

      .banner-icon {
        font-size: 16px;
        font-weight: 800;
        line-height: 1.2;
      }
      .banner-sub {
        font-size: 12px;
        opacity: 0.92;
        margin-top: 2px;
      }

      .events-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .event-row {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        width: 100%;
        text-align: left;
        background: #fff;
        border: 1px solid var(--border);
        border-radius: 9px;
        padding: 11px 14px;
        cursor: pointer;
        transition: border-color 0.15s ease, background 0.15s ease;
      }

      .event-row:hover {
        background: #f8fafb;
      }

      .event-row.ev-selected {
        border-color: var(--teal);
        box-shadow: 0 0 0 1px var(--teal);
      }

      .event-row.ev-broken {
        background: #fef2f2;
        border: 1.5px solid var(--emergency);
      }

      .event-row.ev-untrusted {
        background: #f8fafb;
        opacity: 0.8;
      }

      .ev-circle {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 12px;
        font-weight: 800;
        flex-shrink: 0;
        margin-top: 2px;
      }
      .circ-ok {
        background: #16a34a;
        color: #fff;
      }
      .circ-bad {
        background: var(--emergency);
        color: #fff;
      }
      .circ-unk {
        background: #cbd5d9;
        color: #475569;
      }

      .ev-body {
        flex: 1;
        min-width: 0;
      }

      .ev-top {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
      }

      .ev-title-group {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 7px;
      }

      .ev-seq {
        font-weight: 700;
        font-size: 13px;
      }

      .type-pill {
        font-size: 10px;
        font-weight: 700;
        padding: 2px 7px;
        border-radius: 5px;
        letter-spacing: 0.03em;
      }
      .type-create {
        background: #dbeafe;
        color: #1e40af;
      }
      .type-hold {
        background: #ede9fe;
        color: #5b21b6;
      }
      .type-confirm {
        background: #dcfce7;
        color: #166534;
      }
      .type-reschedule {
        background: #d1fae5;
        color: #065f46;
      }
      .type-bump {
        background: #fef3c7;
        color: #92400e;
      }
      .type-cancel {
        background: #e2e8f0;
        color: #475569;
      }

      .ev-title {
        font-weight: 600;
        font-size: 13px;
        color: var(--text);
      }

      .ev-time {
        font-size: 12px;
        color: var(--muted);
        flex-shrink: 0;
      }

      .ev-hashes {
        font-size: 11.5px;
        color: var(--muted);
        margin-top: 3px;
      }

      .ev-warn-text {
        font-size: 12px;
        color: var(--emergency);
        font-weight: 600;
        margin-top: 4px;
      }

      .ev-muted-text {
        font-size: 12px;
        color: var(--muted);
        margin-top: 4px;
      }

      /* Right side */
      .right-col {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .side-card {
        padding: 18px 20px;
      }

      .side-title {
        margin: 0 0 12px;
        font-size: 15.5px;
        font-weight: 700;
      }

      .field-caption {
        font-size: 12px;
        color: var(--muted);
        margin-bottom: 6px;
      }

      .payload-box {
        margin: 0;
        background: #f4f7f8;
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 10px 12px;
        font-size: 11.5px;
        line-height: 1.45;
        white-space: pre-wrap;
        word-break: break-all;
      }

      .hash-row {
        display: flex;
        justify-content: space-between;
        padding: 7px 0;
        border-bottom: 1px solid #edf2f4;
        font-size: 12.5px;
      }

      .hash-ok {
        color: #16a34a;
        font-weight: 700;
      }
      .hash-bad {
        color: var(--emergency);
        font-weight: 700;
      }

      .formula-note {
        margin-top: 10px;
        font-size: 11.5px;
        color: var(--muted);
        line-height: 1.45;
      }
      .tamper-note {
        color: var(--emergency);
        font-weight: 600;
        margin-top: 3px;
      }

      .cp-row {
        display: flex;
        justify-content: space-between;
        padding: 8px 0;
        border-bottom: 1px solid #edf2f4;
        font-size: 12.5px;
      }
      .sig-ok {
        color: #16a34a;
      }
      .sig-bad {
        color: var(--emergency);
      }

      .cp-desc {
        margin: 12px 0 0;
        font-size: 12px;
        color: var(--muted);
      }

      .empty-muted {
        color: var(--muted);
        font-size: 12.5px;
        padding: 12px 0;
      }
    `,
  ],
})
export class AuditPageComponent implements OnInit {
  readonly state = inject(BrokerStateService);

  readonly verifyResult = signal<AuditVerifyResult | null>(null);
  readonly verifying = signal<boolean>(false);
  readonly selectedEvent = signal<AuditEvent | null>(null);
  readonly recomputedHash = signal<string | null>(null);

  // Chronological ascending order for intuitive hash-chain reading
  readonly orderedEvents = computed(() =>
    [...this.state.auditEvents()].sort((a, b) => a.seq - b.seq)
  );

  constructor() {
    effect(() => {
      const ev = this.selectedEvent();
      if (ev) {
        void this.computeHashInBrowser(ev);
      }
    });
  }

  ngOnInit(): void {
    void this.verifyChain();
  }

  async verifyChain(): Promise<void> {
    this.verifying.set(true);
    try {
      await this.state.refreshAll();
      const res = await this.state.verifyAuditChain();
      this.verifyResult.set(res);

      const events = this.orderedEvents();
      if (!res.valid && res.firstBrokenSeq !== null) {
        const broken = events.find((e) => e.seq === res.firstBrokenSeq);
        if (broken) {
          this.selectedEvent.set(broken);
          return;
        }
      }
      if (!this.selectedEvent() && events.length > 0) {
        this.selectedEvent.set(events[events.length - 1]);
      }
    } finally {
      this.verifying.set(false);
    }
  }

  async simulateTamper(): Promise<void> {
    const events = this.orderedEvents();
    if (events.length === 0) return;
    const targetSeq =
      this.selectedEvent()?.seq ??
      events[Math.max(0, Math.floor(events.length / 2))].seq;
    this.verifying.set(true);
    try {
      await this.state.tamperDemo(targetSeq);
      await this.verifyChain();
    } finally {
      this.verifying.set(false);
    }
  }

  selectEvent(ev: AuditEvent): void {
    this.selectedEvent.set(ev);
  }

  eventStatus(ev: AuditEvent): 'OK' | 'BROKEN' | 'UNTRUSTED' {
    const vr = this.verifyResult();
    if (!vr || vr.valid || vr.firstBrokenSeq === null) return 'OK';
    if (ev.seq < vr.firstBrokenSeq) return 'OK';
    if (ev.seq === vr.firstBrokenSeq) return 'BROKEN';
    return 'UNTRUSTED';
  }

  canonicalPayload(ev: AuditEvent): string {
    return canonicalStringify(ev.payload);
  }

  shortHash(h: string): string {
    if (!h || h.length < 10) return h;
    return `${h.slice(0, 4)}…${h.slice(-4)}`;
  }

  formatTime(iso: string): string {
    return formatTimeHHMM(Date.parse(iso), HOSPITAL_TIMEZONE);
  }

  private async computeHashInBrowser(ev: AuditEvent): Promise<void> {
    const data = new TextEncoder().encode(ev.prevHash + canonicalStringify(ev.payload));
    const buf = await crypto.subtle.digest('SHA-256', data);
    const hex = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    this.recomputedHash.set(hex);
  }

  exportForAuditor(): void {
    const bundle = {
      exportedAtUtc: new Date().toISOString(),
      verification: this.verifyResult(),
      events: this.orderedEvents(),
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `theatre-broker-audit-seq-${this.state.ledgerSeq()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
}

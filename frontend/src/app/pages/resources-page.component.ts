import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  CELL_MS,
  HOSPITAL_TIMEZONE,
  Resource,
  formatTimeHHMM,
  getHospitalDateString,
  hospitalLocalToUtcMs,
  toCellIndex,
} from '@theatre-broker/shared';
import { BrokerStateService, TimeCellRecord } from '../services/broker-state.service';

@Component({
  selector: 'app-resources-page',
  standalone: true,
  imports: [CommonModule, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="resources-layout">
      <!-- LEFT: LIVE 5-MINUTE TIME CELL GRID -->
      <section class="card grid-card">
        <div class="head-row">
          <div>
            <h1 class="page-title">Time grid: one document per 5-minute cell</h1>
            <p class="subtitle">
              Each resource owns one cell per slot. A unique <code>_id</code> means two bookings can't claim the same cell.
            </p>
          </div>

          <div class="window-controls">
            <input
              type="date"
              [ngModel]="dateStr()"
              (ngModelChange)="dateStr.set($event); loadCells()"
            />
            <select
              [ngModel]="windowStartHour()"
              (ngModelChange)="windowStartHour.set(+$event); loadCells()"
            >
              <option [value]="7">07:00–10:00</option>
              <option [value]="10">10:00–13:00</option>
              <option [value]="13">13:00–16:00</option>
              <option [value]="16">16:00–19:00</option>
            </select>
            <button type="button" class="btn btn-outline btn-sm" (click)="loadCells()">
              Refresh
            </button>
          </div>
        </div>

        <div class="cell-grid">
          <!-- Header Axis -->
          <div class="cell-axis">
            <div class="cell-res-col"></div>
            <div class="cell-ticks">
              @for (h of hourLabels(); track h) {
                <span class="tabular">{{ h }}</span>
              }
            </div>
          </div>

          @for (res of state.resources(); track res.id) {
            <div class="cell-row">
              <div class="cell-res-col">
                <div class="res-name">{{ res.name }}</div>
                <div class="res-turn">{{ res.turnoverMinutes }} min turnover</div>
              </div>

              <div class="cells-strip">
                @for (c of cellIndices(); track c) {
                  @let doc = cellLookup().get(res.id + '|' + c);
                  <button
                    type="button"
                    class="cell-box"
                    [class.cell-booked-em]="doc?.kind === 'BOOKED' && doc?.priority === 'EMERGENCY'"
                    [class.cell-booked-ur]="doc?.kind === 'BOOKED' && doc?.priority === 'URGENT'"
                    [class.cell-booked-el]="doc?.kind === 'BOOKED' && doc?.priority === 'ELECTIVE'"
                    [class.cell-hold]="doc?.kind === 'HOLD'"
                    [class.cell-turnover]="doc?.kind === 'TURNOVER'"
                    [class.cell-selected]="selectedCell()?._id === doc?._id && !!doc"
                    [title]="cellTitle(res, c, doc)"
                    (click)="selectCell(res, c, doc)"
                  ></button>
                }
              </div>
            </div>
          }
        </div>

        <div class="cell-legend">
          <span class="leg"><span class="sw sw-ur"></span> Urgent</span>
          <span class="leg"><span class="sw sw-el"></span> Elective</span>
          <span class="leg"><span class="sw sw-em"></span> Emergency</span>
          <span class="leg"><span class="sw sw-hold"></span> Hold</span>
          <span class="leg"><span class="sw sw-turn"></span> Turnover</span>
          <span class="leg"><span class="sw sw-empty"></span> Free</span>
        </div>

        <!-- Bottom Inspector & Collision Box -->
        <div class="inspect-grid">
          <div>
            <div class="inspect-label">Stored cell</div>
            <pre class="json-dark mono">{{ selectedCellJson() }}</pre>
          </div>

          <div>
            <div class="inspect-label">Collision on duplicate claim</div>
            <div class="collision-box mono">
              <div class="col-err">
                insertMany → E11000 duplicate key<br />
                <strong>{{ collisionKey() }}</strong>
              </div>
              <div class="col-desc">
                Result: nothing is kept.<br />
                Cells claimed so far are deleted<br />
                and the API replies 409 with the<br />
                next free slot.
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- RIGHT: 5-STEP SAGA + DEMO CONTROLS -->
      <aside class="saga-col">
        <div class="card saga-card">
          <h2 class="saga-title">Booking without transactions</h2>
          <p class="subtitle">Works on a standalone MongoDB, no replica set.</p>

          <ol class="saga-steps">
            <li>
              <span class="step-num">1</span>
              <div>
                <strong>Plan</strong>
                <p>The shared rules package works out every cell each resource needs, turnover included.</p>
              </div>
            </li>
            <li>
              <span class="step-num">2</span>
              <div>
                <strong>Journal</strong>
                <p>Write the operation as PENDING with the cells it intends to claim.</p>
              </div>
            </li>
            <li>
              <span class="step-num">3</span>
              <div>
                <strong>Claim cells</strong>
                <p>Insert cells in sorted resource order. One duplicate key means undo everything and return 409.</p>
              </div>
            </li>
            <li>
              <span class="step-num">4</span>
              <div>
                <strong>Commit</strong>
                <p>Mark the booking CONFIRMED and the operation COMMITTED, then append the ledger events.</p>
              </div>
            </li>
            <li>
              <span class="step-num">5</span>
              <div>
                <strong>Recover</strong>
                <p>On startup, any PENDING operation older than a minute is rolled back or finished.</p>
              </div>
            </li>
          </ol>

          <div class="holds-note">
            <strong>Holds</strong> use the same cells with an expiry time. A claim that hits an expired hold deletes it and retries, so correctness never depends on a cron job.
          </div>
        </div>

        <div class="card saga-card">
          <h2 class="saga-title">Demo dataset</h2>
          <p class="subtitle">
            Reset the database and re-seed a fresh 7-day hospital schedule and audit ledger.
          </p>
          <div class="demo-actions">
            <button
              type="button"
              class="btn btn-outline"
              [disabled]="reseeding()"
              (click)="reseed()"
            >
              {{ reseeding() ? 'Reseeding...' : 'Reset & reseed hospital week' }}
            </button>
          </div>
          @if (reseedMsg()) {
            <div class="reseed-ok">{{ reseedMsg() }}</div>
          }
        </div>
      </aside>
    </div>
  `,
  styles: [
    `
      .resources-layout {
        display: grid;
        grid-template-columns: minmax(0, 1.55fr) 360px;
        gap: 18px;
        align-items: start;
      }

      @media (max-width: 1100px) {
        .resources-layout {
          grid-template-columns: 1fr;
        }
      }

      .grid-card {
        padding: 18px 20px;
      }

      .head-row {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        flex-wrap: wrap;
        gap: 12px;
        margin-bottom: 14px;
      }

      .page-title {
        margin: 0;
        font-size: 16.5px;
        font-weight: 700;
      }

      .subtitle {
        margin: 3px 0 0;
        font-size: 12.5px;
        color: var(--muted);
      }

      .window-controls {
        display: flex;
        align-items: center;
        gap: 8px;
      }

      .window-controls input,
      .window-controls select {
        height: 32px;
        border: 1px solid #d4dde0;
        border-radius: 7px;
        padding: 0 8px;
        font-size: 12px;
        background: #fff;
      }

      .btn-sm {
        padding: 6px 11px;
        font-size: 12px;
      }

      .cell-grid {
        margin-top: 8px;
      }

      .cell-axis,
      .cell-row {
        display: grid;
        grid-template-columns: 112px minmax(0, 1fr);
        align-items: center;
        gap: 10px;
      }

      .cell-axis {
        margin-bottom: 6px;
      }

      .cell-ticks {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        font-size: 11px;
        color: var(--muted);
      }

      .cell-row {
        margin-bottom: 8px;
      }

      .cell-res-col {
        line-height: 1.25;
      }

      .res-name {
        font-weight: 700;
        font-size: 12.5px;
      }

      .res-turn {
        font-size: 11px;
        color: var(--muted);
      }

      .cells-strip {
        display: grid;
        grid-template-columns: repeat(36, minmax(0, 1fr));
        gap: 2px;
      }

      .cell-box {
        height: 28px;
        border: 1px solid #dde4e7;
        border-radius: 3px;
        background: #ffffff;
        padding: 0;
        cursor: pointer;
      }

      .cell-box.cell-booked-em {
        background: var(--emergency);
        border-color: #a6251d;
      }
      .cell-box.cell-booked-ur {
        background: var(--urgent);
        border-color: #b86c11;
      }
      .cell-box.cell-booked-el {
        background: var(--elective);
        border-color: #21527d;
      }
      .cell-box.cell-hold {
        background: var(--hold-bg);
        border: 1px dashed var(--elective);
      }
      .cell-box.cell-turnover {
        background: var(--turnover-bg);
        border-color: #cbd5d9;
      }
      .cell-box.cell-selected {
        outline: 2px solid #0a2626;
        outline-offset: 1px;
      }

      .cell-legend {
        display: flex;
        flex-wrap: wrap;
        gap: 14px;
        margin: 12px 0 16px;
        font-size: 11.5px;
        color: var(--muted);
      }
      .leg {
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      .sw {
        width: 11px;
        height: 11px;
        border-radius: 3px;
        display: inline-block;
      }
      .sw-ur {
        background: var(--urgent);
      }
      .sw-el {
        background: var(--elective);
      }
      .sw-em {
        background: var(--emergency);
      }
      .sw-hold {
        background: var(--hold-bg);
        border: 1px dashed var(--elective);
      }
      .sw-turn {
        background: var(--turnover-bg);
        border: 1px solid #cbd5d9;
      }
      .sw-empty {
        background: #fff;
        border: 1px solid #dde4e7;
      }

      .inspect-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 14px;
        margin-top: 8px;
      }

      @media (max-width: 760px) {
        .inspect-grid {
          grid-template-columns: 1fr;
        }
      }

      .inspect-label {
        font-size: 12px;
        color: var(--muted);
        margin-bottom: 6px;
        font-weight: 600;
      }

      .json-dark {
        margin: 0;
        background: #0a2626;
        color: #d7eceb;
        border-radius: 9px;
        padding: 14px 16px;
        font-size: 12px;
        line-height: 1.5;
        overflow-x: auto;
        min-height: 138px;
      }

      .collision-box {
        background: #fef2f2;
        border: 1px solid #fecaca;
        color: #7f1d1d;
        border-radius: 9px;
        padding: 14px 16px;
        font-size: 12px;
        line-height: 1.55;
        min-height: 138px;
      }

      .col-err {
        margin-bottom: 10px;
      }

      /* Right Saga column */
      .saga-col {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .saga-card {
        padding: 18px 20px;
      }

      .saga-title {
        margin: 0;
        font-size: 16px;
        font-weight: 700;
      }

      .saga-steps {
        list-style: none;
        padding: 0;
        margin: 14px 0 0;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .saga-steps li {
        display: flex;
        gap: 12px;
        align-items: flex-start;
        padding-bottom: 10px;
        border-bottom: 1px solid #edf2f4;
      }
      .saga-steps li:last-child {
        border-bottom: none;
        padding-bottom: 0;
      }

      .step-num {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        background: var(--teal);
        color: #fff;
        font-weight: 700;
        font-size: 12px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        margin-top: 2px;
      }

      .saga-steps strong {
        font-size: 13.5px;
      }
      .saga-steps p {
        margin: 2px 0 0;
        font-size: 12px;
        color: var(--muted);
      }

      .holds-note {
        margin-top: 14px;
        padding-top: 12px;
        border-top: 1px solid var(--border);
        font-size: 12px;
        color: var(--muted);
      }

      .demo-actions {
        margin-top: 12px;
      }

      .reseed-ok {
        margin-top: 10px;
        font-size: 12px;
        color: #166534;
        background: #ecfdf5;
        border: 1px solid #bbf7d0;
        padding: 8px 10px;
        border-radius: 7px;
      }
    `,
  ],
})
export class ResourcesPageComponent implements OnInit {
  readonly state = inject(BrokerStateService);

  readonly dateStr = signal<string>(
    getHospitalDateString(Date.now(), HOSPITAL_TIMEZONE)
  );
  readonly windowStartHour = signal<number>(10);
  readonly cells = signal<TimeCellRecord[]>([]);
  readonly selectedCell = signal<TimeCellRecord | null>(null);
  readonly reseeding = signal<boolean>(false);
  readonly reseedMsg = signal<string | null>(null);

  readonly fromCell = computed(() => {
    const hh = `${String(this.windowStartHour()).padStart(2, '0')}:00`;
    const startMs = hospitalLocalToUtcMs(this.dateStr(), hh, HOSPITAL_TIMEZONE);
    return toCellIndex(startMs);
  });

  readonly cellIndices = computed(() =>
    Array.from({ length: 36 }, (_, i) => this.fromCell() + i)
  );

  readonly hourLabels = computed(() => {
    const h = this.windowStartHour();
    return [0, 1, 2].map((off) => `${String(h + off).padStart(2, '0')}:00`);
  });

  readonly cellLookup = computed(() => {
    const map = new Map<string, TimeCellRecord>();
    for (const c of this.cells()) {
      map.set(c._id, c);
    }
    return map;
  });

  readonly selectedCellJson = computed(() => {
    const c = this.selectedCell() ?? this.cells()[0];
    if (!c) {
      return '{\n  "info": "No occupied cells in this 3-hour window"\n}';
    }
    return JSON.stringify(
      {
        _id: c._id,
        resourceId: c.resourceId,
        cell: c.cell,
        bookingId: c.bookingId,
        kind: c.kind,
        priority: c.priority,
      },
      null,
      2
    );
  });

  readonly collisionKey = computed(() => {
    const c = this.selectedCell() ?? this.cells()[0];
    return c?._id ?? `OT-1|${this.fromCell()}`;
  });

  ngOnInit(): void {
    void this.loadCells();
  }

  async loadCells(): Promise<void> {
    const from = this.fromCell();
    const to = from + 36;
    const list = await this.state.getTimeCells(from, to);
    this.cells.set(list);
    if (list.length > 0) {
      this.selectedCell.set(list[0]);
    } else {
      this.selectedCell.set(null);
    }
  }

  selectCell(res: Resource, cellIdx: number, doc?: TimeCellRecord): void {
    if (doc) {
      this.selectedCell.set(doc);
    } else {
      this.selectedCell.set({
        _id: `${res.id}|${cellIdx}`,
        resourceId: res.id,
        cell: cellIdx,
        bookingId: '— (free cell)',
        kind: 'BOOKED',
        priority: 'NONE',
        expiresAt: null,
      });
    }
  }

  cellTitle(res: Resource, cellIdx: number, doc?: TimeCellRecord): string {
    const time = formatTimeHHMM(cellIdx * CELL_MS, HOSPITAL_TIMEZONE);
    if (!doc) return `${res.name} @ ${time} — Free`;
    return `${res.name} @ ${time} — ${doc.kind} (${doc.bookingId})`;
  }

  async reseed(): Promise<void> {
    this.reseeding.set(true);
    this.reseedMsg.set(null);
    try {
      const res = await this.state.reseedDatabase();
      this.reseedMsg.set(
        `Seeded ${res.bookingsCreated} bookings/holds (ledger seq ${res.ledgerSeq}).`
      );
      await this.loadCells();
    } finally {
      this.reseeding.set(false);
    }
  }
}

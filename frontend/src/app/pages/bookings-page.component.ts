import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import {
  Booking,
  HOLD_TTL_MS,
  HOSPITAL_TIMEZONE,
  Priority,
  formatDateShort,
  formatTimeHHMM,
  getHospitalDateString,
  getTurnoverMs,
  hospitalLocalToUtcMs,
  validateBookingPlacement,
} from '@theatre-broker/shared';
import { BrokerStateService } from '../services/broker-state.service';

@Component({
  selector: 'app-bookings-page',
  standalone: true,
  imports: [CommonModule, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bookings-layout">
      <!-- LEFT: NEW BOOKING FORM + MINI TIMELINE -->
      <section class="card form-card">
        <div class="form-head">
          <div>
            <h1 class="page-title">New booking</h1>
            <p class="subtitle">
              Create a 5-minute soft hold while you review, or confirm immediately.
            </p>
          </div>
          @if (editingManualBookingId()) {
            <span class="manual-pill">Resolving manual-action booking</span>
          }
        </div>

        <div class="row-2">
          <label class="field">
            <span class="field-lbl">Procedure</span>
            <input
              type="text"
              [ngModel]="procedure()"
              (ngModelChange)="procedure.set($event)"
              [disabled]="!!activeHold()"
              placeholder="e.g. Hernia repair · second case"
            />
          </label>

          <div class="field">
            <span class="field-lbl">Priority</span>
            <div class="seg-group">
              <button
                type="button"
                class="seg-btn"
                [class.seg-em]="priority() === 'EMERGENCY'"
                [disabled]="!!activeHold()"
                (click)="priority.set('EMERGENCY')"
              >
                Emergency
              </button>
              <button
                type="button"
                class="seg-btn"
                [class.seg-ur]="priority() === 'URGENT'"
                [disabled]="!!activeHold()"
                (click)="priority.set('URGENT')"
              >
                Urgent
              </button>
              <button
                type="button"
                class="seg-btn"
                [class.seg-el]="priority() === 'ELECTIVE'"
                [disabled]="!!activeHold()"
                (click)="priority.set('ELECTIVE')"
              >
                Elective
              </button>
            </div>
          </div>
        </div>

        <div class="row-3">
          <label class="field">
            <span class="field-lbl">Date</span>
            <input
              type="date"
              [ngModel]="dateStr()"
              (ngModelChange)="dateStr.set($event)"
              [disabled]="!!activeHold()"
            />
          </label>
          <label class="field">
            <span class="field-lbl">Start</span>
            <input
              type="time"
              step="300"
              [ngModel]="startTime()"
              (ngModelChange)="startTime.set($event)"
              [disabled]="!!activeHold()"
            />
          </label>
          <label class="field">
            <span class="field-lbl">Duration</span>
            <select
              [ngModel]="durationMin()"
              (ngModelChange)="durationMin.set(+$event)"
              [disabled]="!!activeHold()"
            >
              <option [value]="60">1 h</option>
              <option [value]="90">1 h 30 min</option>
              <option [value]="120">2 h</option>
              <option [value]="150">2 h 30 min</option>
              <option [value]="180">3 h</option>
              <option [value]="210">3 h 30 min</option>
            </select>
          </label>
        </div>

        <div class="field-lbl" style="margin-top: 10px; margin-bottom: 6px">Resources</div>
        <div class="res-grid">
          <label class="res-box">
            <div class="res-box-top">
              <span class="res-role">Theatre</span>
              <span class="res-turn">Turnover {{ turnoverFor(theatreId()) }} min</span>
            </div>
            <select
              [ngModel]="theatreId()"
              (ngModelChange)="theatreId.set($event)"
              [disabled]="!!activeHold()"
            >
              @for (r of theatres(); track r.id) {
                <option [value]="r.id">{{ r.name }}</option>
              }
            </select>
          </label>

          <label class="res-box">
            <div class="res-box-top">
              <span class="res-role">Surgeon</span>
              <span class="res-turn">Turnover {{ turnoverFor(surgeonId()) }} min</span>
            </div>
            <select
              [ngModel]="surgeonId()"
              (ngModelChange)="surgeonId.set($event)"
              [disabled]="!!activeHold()"
            >
              @for (r of surgeons(); track r.id) {
                <option [value]="r.id">{{ r.name }}</option>
              }
            </select>
          </label>

          <label class="res-box">
            <div class="res-box-top">
              <span class="res-role">Anaesthetist</span>
              <span class="res-turn">Turnover {{ turnoverFor(anaesthetistId()) }} min</span>
            </div>
            <select
              [ngModel]="anaesthetistId()"
              (ngModelChange)="anaesthetistId.set($event)"
              [disabled]="!!activeHold()"
            >
              @for (r of anaesthetists(); track r.id) {
                <option [value]="r.id">{{ r.name }}</option>
              }
            </select>
          </label>

          <label class="res-box">
            <div class="res-box-top">
              <span class="res-role">Equipment</span>
              <span class="res-turn">Turnover {{ turnoverFor(equipmentId()) }} min</span>
            </div>
            <select
              [ngModel]="equipmentId()"
              (ngModelChange)="equipmentId.set($event)"
              [disabled]="!!activeHold()"
            >
              @for (r of equipmentList(); track r.id) {
                <option [value]="r.id">{{ r.name }} · {{ r.subtitle }}</option>
              }
            </select>
          </label>
        </div>

        <!-- Mini Timeline Around Slot -->
        <div class="mini-wrap">
          <div class="mini-title">
            {{ resourceName(theatreId()) }} around your slot
          </div>
          <div class="mini-track">
            @for (slot of miniExistingSlots(); track slot.id) {
              <div
                class="mini-bar"
                [class.priority-emergency]="slot.priority === 'EMERGENCY'"
                [class.priority-urgent]="slot.priority === 'URGENT'"
                [class.priority-elective]="slot.priority === 'ELECTIVE'"
                [style.left.%]="miniPct(slot.startMs)"
                [style.width.%]="miniWidthPct(slot.startMs, slot.endMs)"
              >
                <span>{{ slot.procedure }}</span>
              </div>
              <div
                class="mini-turnover"
                [style.left.%]="miniPct(slot.endMs)"
                [style.width.%]="miniWidthPct(slot.endMs, slot.endMs + 30 * 60000)"
              ></div>
            }

            <!-- Proposed / Held slot -->
            <div
              class="mini-bar mini-yours"
              [class.mini-conflict]="!activeHold() && !validation().valid"
              [style.left.%]="miniPct(proposedStartMs())"
              [style.width.%]="miniWidthPct(proposedStartMs(), proposedEndMs())"
            >
              <span>{{ activeHold() ? 'Your hold' : 'Proposed slot' }}</span>
            </div>
            <div
              class="mini-turnover"
              [style.left.%]="miniPct(proposedEndMs())"
              [style.width.%]="miniWidthPct(proposedEndMs(), proposedEndMs() + 30 * 60000)"
            ></div>
          </div>
          <div class="mini-axis tabular">
            @for (t of miniTicks(); track t.label) {
              <span>{{ t.label }}</span>
            }
          </div>
        </div>

        @if (validation().doubleHatWarning) {
          <div class="warn-banner">
            ! {{ validation().doubleHatWarning }}
          </div>
        }

        @if (errorMsg()) {
          <div class="err-banner">{{ errorMsg() }}</div>
        }

        @if (successMsg()) {
          <div class="ok-banner">{{ successMsg() }}</div>
        }

        <div class="form-footer">
          @if (activeHold(); as hold) {
            <button
              type="button"
              class="btn btn-outline"
              [disabled]="submitting()"
              (click)="releaseHold(hold)"
            >
              Release hold
            </button>
            <button
              type="button"
              class="btn btn-teal"
              [disabled]="submitting()"
              (click)="confirmHold(hold)"
            >
              Confirm booking
            </button>
          } @else {
            <div class="footer-left">
              @if (editingManualBookingId()) {
                <button
                  type="button"
                  class="btn btn-outline"
                  (click)="editingManualBookingId.set(null)"
                >
                  Cancel edit
                </button>
              }
              <button
                type="button"
                class="btn btn-outline"
                [disabled]="submitting() || !validation().valid || !!editingManualBookingId()"
                (click)="createHold()"
              >
                Create 5-min hold
              </button>
            </div>

            <button
              type="button"
              class="btn btn-teal"
              [disabled]="submitting() || (!validation().valid && priority() !== 'EMERGENCY')"
              (click)="bookDirectly()"
            >
              {{ editingManualBookingId() ? 'Save rescheduled slot' : 'Confirm booking' }}
            </button>
          }
        </div>
      </section>

      <!-- RIGHT: HOLD COUNTDOWN + PER-RESOURCE OCCUPANCY -->
      <aside class="right-col">
        @if (activeHold(); as hold) {
          <div class="card hold-box">
            <div class="hold-box-top">
              <span class="hold-box-lbl">Hold active</span>
              <span class="badge-el">● {{ hold.priority | titlecase }}</span>
            </div>
            <div class="hold-timer-row">
              <span class="hold-timer tabular">{{ holdRemainingText(hold) }}</span>
              <span class="hold-exp tabular">
                Hold expires at {{ formatTime(hold.expiresAtUtc!) }}
              </span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" [style.width.%]="holdRemainingPct(hold)"></div>
            </div>
            <p class="hold-hint">
              If the hold runs out before you confirm, resources are released and you'll need to start again.
            </p>
          </div>
        }

        <div class="card occ-card">
          <h2 class="occ-title">Time each resource is occupied</h2>
          <p class="occ-sub tabular">
            Surgery {{ formatTimeMs(proposedStartMs()) }}–{{ formatTimeMs(proposedEndMs()) }} plus turnover
          </p>

          <div class="occ-list">
            @for (c of validation().checks; track c.resourceId) {
              <div class="occ-row" [class.occ-conflict]="!c.ok && !activeHold()">
                <div class="occ-name">{{ c.resourceName }}</div>
                <div class="occ-window tabular">
                  {{ formatTimeMs(proposedStartMs()) }}–{{ formatTimeMs(proposedEndMs()) }}
                </div>
                <div class="occ-free tabular">
                  @if (c.ok || activeHold()) {
                    free from {{ formatTimeMs(c.freeFromMs) }}
                  } @else {
                    <span class="conflict-txt">{{ c.reason }}</span>
                  }
                </div>
              </div>
            }
          </div>

          @if (validation().valid || activeHold()) {
            <div class="occ-status-ok">
              All four resources are free for this window. Booking takes all of them or none.
            </div>
          } @else {
            <div class="occ-status-bad">
              One or more resources conflict with this window.
              @if (validation().nextValidStartMs !== null) {
                <button
                  type="button"
                  class="link-btn"
                  (click)="jumpToNextValid()"
                >
                  Use earliest free slot ({{ formatTimeMs(validation().nextValidStartMs!) }})
                </button>
              }
            </div>
          }
        </div>
      </aside>
    </div>

    <!-- SCHEDULED & MANUAL-ACTION BOOKINGS TABLE -->
    <section class="card list-card">
      <div class="list-head">
        <h2 class="occ-title">Active & Pending-Action Bookings</h2>
        <span class="subtitle tabular">{{ state.bookings().length }} total active records</span>
      </div>

      <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>Procedure</th>
              <th>Priority</th>
              <th>Status</th>
              <th>Window ({{ tzLabel() }})</th>
              <th>Resources</th>
              <th class="right">Actions</th>
            </tr>
          </thead>
          <tbody>
            @for (b of state.bookings(); track b.id) {
              <tr [class.manual-row]="b.status === 'NEEDS_MANUAL_ACTION'">
                <td>
                  <strong>{{ b.procedure }}</strong>
                  @if (b.manualActionReason) {
                    <div class="manual-sub">{{ b.manualActionReason }}</div>
                  }
                </td>
                <td>
                  <span class="prio-tag" [class]="'prio-' + b.priority.toLowerCase()">
                    {{ b.priority }}
                  </span>
                </td>
                <td>
                  <span class="status-tag" [class.status-manual]="b.status === 'NEEDS_MANUAL_ACTION'">
                    {{ b.status }}
                  </span>
                </td>
                <td class="tabular">
                  {{ formatShort(b.startUtc) }} · {{ formatTime(b.startUtc) }}–{{ formatTime(b.endUtc) }}
                </td>
                <td>
                  {{ resourceName(b.resources.theatreId) }} ·
                  {{ resourceName(b.resources.surgeonId) }} ·
                  {{ resourceName(b.resources.anaesthetistId) }} ·
                  {{ resourceName(b.resources.equipmentId) }}
                </td>
                <td class="right actions-cell">
                  @if (b.status === 'NEEDS_MANUAL_ACTION') {
                    <button
                      type="button"
                      class="btn btn-teal btn-xs"
                      (click)="loadForManualReschedule(b)"
                    >
                      Reschedule
                    </button>
                  }
                  @if (b.status === 'HOLD') {
                    <button
                      type="button"
                      class="btn btn-teal btn-xs"
                      (click)="confirmHold(b)"
                    >
                      Confirm
                    </button>
                  }
                  <button
                    type="button"
                    class="btn btn-outline btn-xs"
                    [disabled]="submitting()"
                    (click)="cancelBooking(b)"
                  >
                    Cancel
                  </button>
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    </section>
  `,
  styles: [
    `
      .bookings-layout {
        display: grid;
        grid-template-columns: minmax(0, 1.35fr) minmax(320px, 1fr);
        gap: 18px;
        align-items: start;
      }

      @media (max-width: 1024px) {
        .bookings-layout {
          grid-template-columns: 1fr;
        }
      }

      .form-card {
        padding: 20px 22px;
      }

      .form-head {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
        margin-bottom: 16px;
      }

      .page-title {
        margin: 0;
        font-size: 18px;
        font-weight: 700;
      }

      .subtitle {
        margin: 3px 0 0;
        color: var(--muted);
        font-size: 12.5px;
      }

      .manual-pill {
        background: #fef2f2;
        color: var(--emergency);
        border: 1px solid #fecaca;
        font-size: 11.5px;
        font-weight: 600;
        padding: 4px 10px;
        border-radius: 999px;
      }

      .row-2 {
        display: grid;
        grid-template-columns: 1.4fr 1fr;
        gap: 12px;
        margin-bottom: 12px;
      }

      .row-3 {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 12px;
        margin-bottom: 10px;
      }

      .field {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }

      .field-lbl {
        font-size: 12px;
        color: var(--muted);
        font-weight: 500;
      }

      .field input,
      .field select {
        height: 36px;
        border: 1px solid #d4dde0;
        border-radius: 8px;
        padding: 0 10px;
        font-size: 13px;
        background: #fff;
        color: var(--text);
      }

      .seg-group {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        border: 1px solid #d4dde0;
        border-radius: 8px;
        overflow: hidden;
        height: 36px;
      }

      .seg-btn {
        border: none;
        background: #fff;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        color: var(--text);
        border-right: 1px solid #d4dde0;
      }
      .seg-btn:last-child {
        border-right: none;
      }
      .seg-btn.seg-em {
        background: var(--emergency);
        color: #fff;
      }
      .seg-btn.seg-ur {
        background: var(--urgent);
        color: #fff;
      }
      .seg-btn.seg-el {
        background: var(--elective);
        color: #fff;
      }

      .res-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
        margin-bottom: 14px;
      }

      .res-box {
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 9px 11px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }

      .res-box-top {
        display: flex;
        justify-content: space-between;
        font-size: 11px;
        color: var(--muted);
      }

      .res-box select {
        border: none;
        padding: 0;
        font-size: 13.5px;
        font-weight: 700;
        background: transparent;
        color: var(--text);
        outline: none;
      }

      /* Mini timeline */
      .mini-wrap {
        margin-top: 6px;
      }
      .mini-title {
        font-size: 12px;
        color: var(--muted);
        margin-bottom: 6px;
      }
      .mini-track {
        position: relative;
        height: 38px;
        background: #f4f7f8;
        border: 1px solid var(--border);
        border-radius: 7px;
        overflow: hidden;
      }
      .mini-bar {
        position: absolute;
        top: 6px;
        bottom: 6px;
        border-radius: 5px;
        color: #fff;
        font-size: 11px;
        font-weight: 600;
        padding: 0 8px;
        display: flex;
        align-items: center;
        overflow: hidden;
        white-space: nowrap;
        z-index: 2;
      }
      .priority-emergency {
        background: var(--emergency);
      }
      .priority-urgent {
        background: var(--urgent);
      }
      .priority-elective {
        background: var(--elective);
      }
      .mini-turnover {
        position: absolute;
        top: 6px;
        bottom: 6px;
        background: var(--turnover-bg);
        z-index: 1;
      }
      .mini-yours {
        background: var(--hold-bg);
        color: #1e4068;
        border: 1.5px dashed var(--elective);
        z-index: 3;
      }
      .mini-yours.mini-conflict {
        border-color: var(--emergency);
        color: var(--emergency);
        background: rgba(200, 50, 40, 0.12);
      }

      .mini-axis {
        display: flex;
        justify-content: space-between;
        font-size: 11px;
        color: var(--muted);
        margin-top: 4px;
      }

      .warn-banner {
        margin-top: 12px;
        background: #fffbeb;
        border: 1px solid #fde68a;
        color: #92400e;
        border-radius: 8px;
        padding: 9px 12px;
        font-size: 12px;
      }

      .err-banner {
        margin-top: 12px;
        background: #fef2f2;
        border: 1px solid #fecaca;
        color: #991b1b;
        border-radius: 8px;
        padding: 9px 12px;
        font-size: 12px;
      }

      .ok-banner {
        margin-top: 12px;
        background: #ecfdf5;
        border: 1px solid #a7f3d0;
        color: #065f46;
        border-radius: 8px;
        padding: 9px 12px;
        font-size: 12px;
      }

      .form-footer {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 10px;
        margin-top: 18px;
        padding-top: 14px;
        border-top: 1px solid var(--border);
      }
      .footer-left {
        display: flex;
        gap: 8px;
      }

      /* Right column */
      .right-col {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .hold-box {
        padding: 18px 20px;
        border: 1.5px dashed var(--elective);
        background: var(--hold-bg);
      }

      .hold-box-top {
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .hold-box-lbl {
        font-weight: 700;
        font-size: 14px;
      }
      .badge-el {
        background: #eff6ff;
        color: var(--elective);
        font-size: 11.5px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 999px;
      }

      .hold-timer-row {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        margin: 10px 0 8px;
      }
      .hold-timer {
        font-size: 32px;
        font-weight: 800;
      }
      .hold-exp {
        font-size: 12px;
        color: var(--muted);
      }

      .progress-track {
        height: 5px;
        border-radius: 999px;
        background: #dbe4e8;
        overflow: hidden;
      }
      .progress-fill {
        height: 100%;
        background: var(--teal);
      }

      .hold-hint {
        margin: 10px 0 0;
        font-size: 12px;
        color: var(--muted);
      }

      .occ-card {
        padding: 18px 20px;
      }
      .occ-title {
        margin: 0;
        font-size: 15px;
        font-weight: 700;
      }
      .occ-sub {
        margin: 2px 0 12px;
        color: var(--muted);
        font-size: 12px;
      }

      .occ-list {
        display: flex;
        flex-direction: column;
      }
      .occ-row {
        display: grid;
        grid-template-columns: 105px 95px 1fr;
        gap: 8px;
        padding: 9px 0;
        border-bottom: 1px solid #edf2f4;
        font-size: 12.5px;
        align-items: center;
      }
      .occ-row:last-child {
        border-bottom: none;
      }
      .occ-name {
        font-weight: 700;
      }
      .occ-window {
        color: var(--text);
      }
      .occ-free {
        text-align: right;
        color: var(--muted);
      }
      .conflict-txt {
        color: var(--emergency);
        font-weight: 600;
      }

      .occ-status-ok {
        margin-top: 12px;
        background: #ecfdf5;
        border: 1px solid #bbf7d0;
        color: #166534;
        padding: 10px 12px;
        border-radius: 8px;
        font-size: 12px;
      }

      .occ-status-bad {
        margin-top: 12px;
        background: #fef2f2;
        border: 1px solid #fecaca;
        color: #991b1b;
        padding: 10px 12px;
        border-radius: 8px;
        font-size: 12px;
      }

      .link-btn {
        background: none;
        border: none;
        color: var(--teal);
        font-weight: 700;
        text-decoration: underline;
        cursor: pointer;
        padding: 0 4px;
      }

      /* Table */
      .list-card {
        margin-top: 18px;
        padding: 18px 20px;
      }
      .list-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 12px;
      }
      .table-wrap {
        overflow-x: auto;
      }
      .tbl {
        width: 100%;
        border-collapse: collapse;
        font-size: 12.5px;
      }
      .tbl th {
        text-align: left;
        padding: 8px 10px;
        border-bottom: 1px solid var(--border);
        color: var(--muted);
        font-weight: 600;
      }
      .tbl td {
        padding: 9px 10px;
        border-bottom: 1px solid #f0f4f5;
        vertical-align: middle;
      }
      .tbl th.right,
      .tbl td.right {
        text-align: right;
      }
      .manual-row {
        background: #fef2f2;
      }
      .manual-sub {
        font-size: 11px;
        color: #991b1b;
      }
      .prio-tag {
        font-size: 11px;
        font-weight: 700;
        padding: 2px 8px;
        border-radius: 999px;
      }
      .prio-emergency {
        background: #fef2f2;
        color: var(--emergency);
      }
      .prio-urgent {
        background: #fffbeb;
        color: #b45309;
      }
      .prio-elective {
        background: #eff6ff;
        color: var(--elective);
      }
      .status-tag {
        font-size: 11px;
        font-weight: 600;
        color: var(--muted);
      }
      .status-tag.status-manual {
        color: var(--emergency);
        font-weight: 700;
      }
      .actions-cell {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
      }
      .btn-xs {
        padding: 4px 9px;
        font-size: 11.5px;
      }
    `,
  ],
})
export class BookingsPageComponent {
  readonly state = inject(BrokerStateService);
  private readonly router = inject(Router);

  readonly procedure = signal<string>('Hernia repair · second case');
  readonly priority = signal<Priority>('ELECTIVE');
  readonly dateStr = signal<string>(
    getHospitalDateString(Date.now(), HOSPITAL_TIMEZONE)
  );
  readonly startTime = signal<string>('17:15');
  readonly durationMin = signal<number>(90);
  readonly theatreId = signal<string>('OT-1');
  readonly surgeonId = signal<string>('SURG-MEHTA');
  readonly anaesthetistId = signal<string>('ANES-KULKARNI');
  readonly equipmentId = signal<string>('KIT-A');

  readonly editingManualBookingId = signal<string | null>(null);
  readonly submitting = signal<boolean>(false);
  readonly errorMsg = signal<string | null>(null);
  readonly successMsg = signal<string | null>(null);

  readonly activeHold = this.state.activeHold;

  readonly theatres = computed(() =>
    this.state.resources().filter((r) => r.type === 'THEATRE')
  );
  readonly surgeons = computed(() =>
    this.state.resources().filter((r) => r.type === 'SURGEON')
  );
  readonly anaesthetists = computed(() =>
    this.state.resources().filter((r) => r.type === 'ANAESTHETIST')
  );
  readonly equipmentList = computed(() =>
    this.state.resources().filter((r) => r.type === 'EQUIPMENT')
  );

  readonly proposedStartMs = computed(() => {
    const hold = this.activeHold();
    if (hold) return Date.parse(hold.startUtc);
    return hospitalLocalToUtcMs(
      this.dateStr(),
      this.startTime(),
      HOSPITAL_TIMEZONE
    );
  });

  readonly proposedEndMs = computed(() => {
    const hold = this.activeHold();
    if (hold) return Date.parse(hold.endUtc);
    return this.proposedStartMs() + this.durationMin() * 60_000;
  });

  readonly validation = computed(() => {
    const res = {
      theatreId: this.theatreId(),
      surgeonId: this.surgeonId(),
      anaesthetistId: this.anaesthetistId(),
      equipmentId: this.equipmentId(),
    };
    return validateBookingPlacement({
      startMs: this.proposedStartMs(),
      endMs: this.proposedEndMs(),
      resources: res,
      resourceMap: this.state.resourceMap(),
      existingSlots: this.state.activeSlots(),
      excludeBookingId: this.editingManualBookingId() ?? this.activeHold()?.id,
      nowMs: this.state.nowMs(),
    });
  });

  // 6-hour mini window around proposedStartMs
  readonly miniWinStart = computed(() => {
    const center = this.proposedStartMs();
    const hourFloor = Math.floor(center / (3600_000)) * 3600_000;
    return hourFloor - 2 * 3600_000;
  });
  readonly miniWinEnd = computed(() => this.miniWinStart() + 6 * 3600_000);

  readonly miniTicks = computed(() => {
    const s = this.miniWinStart();
    return [0, 2, 4, 6].map((h) => ({
      label: formatTimeHHMM(s + h * 3600_000, HOSPITAL_TIMEZONE),
    }));
  });

  readonly miniExistingSlots = computed(() => {
    const ws = this.miniWinStart();
    const we = this.miniWinEnd();
    const tId = this.theatreId();
    const holdId = this.activeHold()?.id;
    return this.state
      .activeSlots()
      .filter(
        (s) =>
          s.id !== holdId &&
          s.resources.theatreId === tId &&
          s.startMs < we &&
          s.endMs + 30 * 60_000 > ws
      );
  });

  miniPct(ms: number): number {
    const ws = this.miniWinStart();
    const we = this.miniWinEnd();
    return Math.max(0, Math.min(100, ((ms - ws) / (we - ws)) * 100));
  }

  miniWidthPct(startMs: number, endMs: number): number {
    const ws = this.miniWinStart();
    const we = this.miniWinEnd();
    const s = Math.max(startMs, ws);
    const e = Math.min(endMs, we);
    if (e <= s) return 0;
    return ((e - s) / (we - ws)) * 100;
  }

  turnoverFor(resId: string): number {
    return this.state.resourceMap().get(resId)?.turnoverMinutes ?? 0;
  }

  resourceName(id: string): string {
    return this.state.resourceMap().get(id)?.name ?? id;
  }

  tzLabel(): string {
    return HOSPITAL_TIMEZONE;
  }

  formatTime(iso: string): string {
    return formatTimeHHMM(Date.parse(iso), HOSPITAL_TIMEZONE);
  }

  formatTimeMs(ms: number): string {
    return formatTimeHHMM(ms, HOSPITAL_TIMEZONE);
  }

  formatShort(iso: string): string {
    return formatDateShort(Date.parse(iso), HOSPITAL_TIMEZONE);
  }

  holdRemainingText(hold: Booking): string {
    if (!hold.expiresAtUtc) return '00:00';
    const remMs = Math.max(0, Date.parse(hold.expiresAtUtc) - this.state.nowMs());
    const sec = Math.floor(remMs / 1000);
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }

  holdRemainingPct(hold: Booking): number {
    if (!hold.expiresAtUtc) return 0;
    const remMs = Math.max(0, Date.parse(hold.expiresAtUtc) - this.state.nowMs());
    return Math.min(100, Math.max(0, (remMs / HOLD_TTL_MS) * 100));
  }

  jumpToNextValid(): void {
    const next = this.validation().nextValidStartMs;
    if (next === null) return;
    this.dateStr.set(getHospitalDateString(next, HOSPITAL_TIMEZONE));
    this.startTime.set(formatTimeHHMM(next, HOSPITAL_TIMEZONE));
  }

  loadForManualReschedule(b: Booking): void {
    this.editingManualBookingId.set(b.id);
    this.procedure.set(b.procedure);
    this.priority.set(b.priority);
    this.theatreId.set(b.resources.theatreId);
    this.surgeonId.set(b.resources.surgeonId);
    this.anaesthetistId.set(b.resources.anaesthetistId);
    this.equipmentId.set(b.resources.equipmentId);
    const dur = Math.round((Date.parse(b.endUtc) - Date.parse(b.startUtc)) / 60_000);
    this.durationMin.set(dur);
    this.jumpToNextValid();
  }

  async createHold(): Promise<void> {
    this.submitting.set(true);
    this.errorMsg.set(null);
    this.successMsg.set(null);
    try {
      await this.state.createHold({
        procedure: this.procedure().trim() || 'Scheduled surgery',
        priority: this.priority(),
        startUtc: new Date(this.proposedStartMs()).toISOString(),
        endUtc: new Date(this.proposedEndMs()).toISOString(),
        resources: {
          theatreId: this.theatreId(),
          surgeonId: this.surgeonId(),
          anaesthetistId: this.anaesthetistId(),
          equipmentId: this.equipmentId(),
        },
      });
      this.successMsg.set('5-minute soft hold created.');
    } catch (err: unknown) {
      this.errorMsg.set(
        (err as { error?: { error?: string } })?.error?.error ??
          'Unable to create hold'
      );
    } finally {
      this.submitting.set(false);
    }
  }

  async confirmHold(hold: Booking): Promise<void> {
    this.submitting.set(true);
    this.errorMsg.set(null);
    this.successMsg.set(null);
    try {
      await this.state.confirmHold(hold.holdId ?? hold.id);
      this.successMsg.set(`Confirmed "${hold.procedure}" into permanent booking.`);
    } catch (err: unknown) {
      this.errorMsg.set(
        (err as { error?: { error?: string } })?.error?.error ??
          'Failed to confirm hold'
      );
      await this.state.refreshAll();
    } finally {
      this.submitting.set(false);
    }
  }

  async releaseHold(hold: Booking): Promise<void> {
    this.submitting.set(true);
    this.errorMsg.set(null);
    try {
      await this.state.releaseHold(hold.holdId ?? hold.id);
      this.successMsg.set('Hold released.');
    } catch (err: unknown) {
      this.errorMsg.set(
        (err as { error?: { error?: string } })?.error?.error ??
          'Failed to release hold'
      );
    } finally {
      this.submitting.set(false);
    }
  }

  async bookDirectly(): Promise<void> {
    this.submitting.set(true);
    this.errorMsg.set(null);
    this.successMsg.set(null);
    try {
      const manualId = this.editingManualBookingId();
      if (manualId) {
        await this.state.rescheduleBooking(manualId, {
          startUtc: new Date(this.proposedStartMs()).toISOString(),
          endUtc: new Date(this.proposedEndMs()).toISOString(),
          theatreId: this.theatreId(),
        });
        this.editingManualBookingId.set(null);
        this.successMsg.set('Manual-action booking rescheduled.');
        return;
      }

      await this.state.createBooking({
        procedure: this.procedure().trim() || 'Scheduled surgery',
        priority: this.priority(),
        startUtc: new Date(this.proposedStartMs()).toISOString(),
        endUtc: new Date(this.proposedEndMs()).toISOString(),
        resources: {
          theatreId: this.theatreId(),
          surgeonId: this.surgeonId(),
          anaesthetistId: this.anaesthetistId(),
          equipmentId: this.equipmentId(),
        },
        allowPreempt: this.priority() === 'EMERGENCY',
      });
      this.successMsg.set('Booking confirmed and written to audit ledger.');
      void this.router.navigate(['/timeline']);
    } catch (err: unknown) {
      this.errorMsg.set(
        (err as { error?: { error?: string } })?.error?.error ??
          'Booking conflict detected'
      );
    } finally {
      this.submitting.set(false);
    }
  }

  async cancelBooking(b: Booking): Promise<void> {
    this.submitting.set(true);
    this.errorMsg.set(null);
    try {
      await this.state.cancelBooking(b.id);
    } catch (err: unknown) {
      this.errorMsg.set(
        (err as { error?: { error?: string } })?.error?.error ??
          'Failed to cancel booking'
      );
    } finally {
      this.submitting.set(false);
    }
  }
}

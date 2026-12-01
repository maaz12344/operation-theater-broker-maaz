import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  ViewChild,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  Booking,
  CELL_MS,
  CascadeMove,
  CascadePlan,
  HOLD_TTL_MS,
  HOSPITAL_TIMEZONE,
  PlacementValidationResult,
  Resource,
  ResourceType,
  formatDateLong,
  formatDateShort,
  formatTimeHHMM,
  getHospitalDateString,
  getTurnoverMs,
  hospitalLocalToUtcMs,
  slotUsesResource,
  snapToCellStart,
  validateBookingPlacement,
} from '@theatre-broker/shared';
import { BrokerStateService } from '../services/broker-state.service';

interface DragSession {
  booking: Booking;
  origStartMs: number;
  origEndMs: number;
  origTheatreId: string;
  proposedStartMs: number;
  proposedEndMs: number;
  proposedTheatreId: string;
  startClientX: number;
  trackWidth: number;
  active: boolean;
  validation: PlacementValidationResult;
}

@Component({
  selector: 'app-timeline-page',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="timeline-layout">
      <!-- LEFT: MAIN TIMELINE CARD -->
      <section class="card timeline-card">
        @if (whatIfActive()) {
          <div class="card-header whatif-header">
            <div class="header-left">
              <h1 class="page-title">Emergency booking · preview</h1>
            </div>
            <div class="legend">
              <span class="legend-item">
                <span class="swatch ghost-swatch"></span> Current position
              </span>
              <span class="legend-item">
                <span class="swatch proposed-swatch"></span> Proposed position
              </span>
            </div>
          </div>

          <!-- Emergency What-If Controls -->
          <div class="whatif-controls">
            <label class="wf-field">
              <span>Procedure</span>
              <input
                type="text"
                [ngModel]="emProcedure()"
                (ngModelChange)="emProcedure.set($event); runWhatIf()"
              />
            </label>
            <label class="wf-field wf-sm">
              <span>Start ({{ selectedDate() }})</span>
              <input
                type="time"
                step="300"
                [ngModel]="emStartTime()"
                (ngModelChange)="emStartTime.set($event); runWhatIf()"
              />
            </label>
            <label class="wf-field wf-xs">
              <span>Duration</span>
              <select
                [ngModel]="emDurationMin()"
                (ngModelChange)="emDurationMin.set(+$event); runWhatIf()"
              >
                <option [value]="60">1 h</option>
                <option [value]="90">1 h 30 min</option>
                <option [value]="120">2 h</option>
                <option [value]="150">2 h 30 min</option>
                <option [value]="180">3 h</option>
              </select>
            </label>
            <label class="wf-field wf-sm">
              <span>Theatre</span>
              <select
                [ngModel]="emTheatreId()"
                (ngModelChange)="emTheatreId.set($event); runWhatIf()"
              >
                @for (r of theatres(); track r.id) {
                  <option [value]="r.id">{{ r.name }}</option>
                }
              </select>
            </label>
            <label class="wf-field wf-sm">
              <span>Surgeon</span>
              <select
                [ngModel]="emSurgeonId()"
                (ngModelChange)="emSurgeonId.set($event); runWhatIf()"
              >
                @for (r of surgeons(); track r.id) {
                  <option [value]="r.id">{{ r.name }}</option>
                }
              </select>
            </label>
            <label class="wf-field wf-sm">
              <span>Anaesthetist</span>
              <select
                [ngModel]="emAnaesthetistId()"
                (ngModelChange)="emAnaesthetistId.set($event); runWhatIf()"
              >
                @for (r of anaesthetists(); track r.id) {
                  <option [value]="r.id">{{ r.name }}</option>
                }
              </select>
            </label>
            <label class="wf-field wf-sm">
              <span>Equipment</span>
              <select
                [ngModel]="emEquipmentId()"
                (ngModelChange)="emEquipmentId.set($event); runWhatIf()"
              >
                @for (r of equipmentList(); track r.id) {
                  <option [value]="r.id">{{ r.name }}</option>
                }
              </select>
            </label>
          </div>
        } @else {
          <div class="card-header">
            <div class="header-left">
              <div class="date-nav">
                <button class="icon-btn" type="button" (click)="shiftDay(-1)" title="Previous day">
                  ‹
                </button>
                <h1 class="page-title">{{ formattedSelectedDate() }}</h1>
                <button class="icon-btn" type="button" (click)="shiftDay(1)" title="Next day">
                  ›
                </button>
                <button class="btn btn-outline btn-sm" type="button" (click)="goToday()">
                  Today
                </button>
              </div>

              <div class="legend">
                <span class="legend-item"><span class="dot emergency"></span> Emergency</span>
                <span class="legend-item"><span class="dot urgent"></span> Urgent</span>
                <span class="legend-item"><span class="dot elective"></span> Elective</span>
                <span class="legend-item"><span class="swatch hold-swatch"></span> Hold</span>
                <span class="legend-item"><span class="swatch turn-swatch"></span> Turnover buffer</span>
              </div>
            </div>

            <div class="header-actions">
              <button class="btn btn-red" type="button" (click)="openWhatIf()">
                Emergency booking
              </button>
              <a class="btn btn-teal" routerLink="/bookings">New booking</a>
            </div>
          </div>
        }

        @if (actionError()) {
          <div class="inline-error">
            <span>{{ actionError() }}</span>
            <button type="button" class="close-x" (click)="actionError.set(null)">×</button>
          </div>
        }

        <!-- TIMELINE GRID -->
        <div class="grid-wrap" #gridWrap>
          <!-- Hour Axis Header -->
          <div class="axis-row">
            <div class="label-col"></div>
            <div class="track-col axis-track" #trackRef>
              @for (h of hourTicks; track h.label) {
                <div class="hour-tick" [style.left.%]="h.pct">
                  <span class="hour-label tabular">{{ h.label }}</span>
                </div>
              }
              @if (nowLinePct() !== null) {
                <div class="now-pill tabular" [style.left.%]="nowLinePct()!">
                  {{ nowLabel() }}
                </div>
              }
            </div>
          </div>

          <!-- Resource Groups -->
          @for (group of resourceGroups(); track group.title) {
            <div class="group-header-row">
              <div class="label-col group-title">{{ group.title }}</div>
              <div class="track-col group-track">
                @for (h of hourTicks; track h.label) {
                  <div class="grid-line" [style.left.%]="h.pct"></div>
                }
                @if (nowLinePct() !== null) {
                  <div class="now-line" [style.left.%]="nowLinePct()!"></div>
                }
              </div>
            </div>

            @for (res of group.items; track res.id) {
              <div
                class="resource-row"
                [attr.data-theatre-id]="res.type === 'THEATRE' ? res.id : null"
              >
                <div class="label-col res-label">
                  <span class="res-name">{{ res.name }}</span>
                  @if (res.type === 'EQUIPMENT' && res.subtitle) {
                    <span class="res-sub">{{ res.subtitle }}</span>
                  }
                </div>

                <div class="track-col res-track">
                  @for (h of hourTicks; track h.label) {
                    <div class="grid-line" [style.left.%]="h.pct"></div>
                  }
                  @if (nowLinePct() !== null) {
                    <div class="now-line" [style.left.%]="nowLinePct()!"></div>
                  }

                  <!-- Existing Bookings & Holds on this resource -->
                  @for (b of bookingsForResource(res.id); track b.id) {
                    @let pos = barPosition(b.startUtc, b.endUtc, res);
                    @let isDraggingThis = drag()?.booking?.id === b.id;
                    @let movedInPlan = whatIfMoveMap().get(b.id);
                    @if (pos) {
                      <!-- Turnover buffer (hide original turnover when bumped in preview) -->
                      @if (!movedInPlan && !isDraggingThis && pos.turnoverWidthPct > 0) {
                        <div
                          class="turnover-bar"
                          [style.left.%]="pos.turnoverLeftPct"
                          [style.width.%]="pos.turnoverWidthPct"
                          [title]="'Turnover buffer: ' + res.turnoverMinutes + ' min'"
                        >
                          @if (res.type === 'EQUIPMENT' && pos.turnoverWidthPct > 3.2) {
                            <span class="turnover-text">turnover</span>
                          }
                        </div>
                      }

                      <!-- Surgery / Hold Bar -->
                      <div
                        class="slot-bar"
                        [class.priority-emergency]="b.priority === 'EMERGENCY' && b.status !== 'HOLD'"
                        [class.priority-urgent]="b.priority === 'URGENT' && b.status !== 'HOLD'"
                        [class.priority-elective]="b.priority === 'ELECTIVE' && b.status !== 'HOLD'"
                        [class.slot-hold]="b.status === 'HOLD'"
                        [class.slot-ghost]="movedInPlan || isDraggingThis"
                        [class.slot-selected]="selectedBooking()?.id === b.id"
                        [class.slot-recently-moved]="state.recentlyMovedIds().has(b.id)"
                        [class.draggable]="b.status === 'CONFIRMED' && !whatIfActive()"
                        [style.left.%]="pos.leftPct"
                        [style.width.%]="pos.widthPct"
                        (pointerdown)="onBarPointerDown($event, b)"
                        (click)="onBarClick($event, b)"
                        [title]="barTooltip(b)"
                      >
                        <span class="slot-label">
                          @if (b.status === 'HOLD') {
                            Hold · {{ b.procedure }}
                          } @else if (isDraggingThis) {
                            {{ b.procedure }}
                          } @else {
                            {{ b.procedure }}
                          }
                        </span>
                      </div>
                    }
                  }

                  <!-- Cross-day / off-screen move badge in What-If Preview -->
                  @for (m of offDayMovesForResource(res); track m.bookingId) {
                    <div class="cross-day-pill">
                      {{ m.procedure }} →
                      @if (m.needsManualAction || !m.toStartUtc) {
                        Manual action
                      } @else {
                        {{ formatShort(m.toStartUtc) }} {{ formatTime(m.toStartUtc) }}
                      }
                    </div>
                  }

                  <!-- What-If Proposed Bumped Positions on this resource -->
                  @for (pm of proposedMovesForResource(res); track pm.move.bookingId) {
                    @if (pm.pos) {
                      @if (pm.pos.turnoverWidthPct > 0) {
                        <div
                          class="turnover-bar"
                          [style.left.%]="pm.pos.turnoverLeftPct"
                          [style.width.%]="pm.pos.turnoverWidthPct"
                        >
                          @if (res.type === 'EQUIPMENT' && pm.pos.turnoverWidthPct > 3.2) {
                            <span class="turnover-text">turnover</span>
                          }
                        </div>
                      }
                      <div
                        class="slot-bar slot-proposed"
                        [class.priority-emergency]="pm.move.priority === 'EMERGENCY'"
                        [class.priority-urgent]="pm.move.priority === 'URGENT'"
                        [class.priority-elective]="pm.move.priority === 'ELECTIVE'"
                        [style.left.%]="pm.pos.leftPct"
                        [style.width.%]="pm.pos.widthPct"
                      >
                        <span class="slot-label">
                          @if (pm.move.depth > 1) {
                            {{ pm.move.procedure }} → {{ formatTime(pm.move.toStartUtc!) }}
                          } @else {
                            → {{ formatTime(pm.move.toStartUtc!) }}
                          }
                        </span>
                      </div>
                    }
                  }

                  <!-- What-If Proposed Incoming Emergency Bar -->
                  @if (whatIfActive() && whatIfPlan() && whatIfUsesResource(res.id)) {
                    @let emPos = barPosition(
                      whatIfPlan()!.incomingBooking.startUtc,
                      whatIfPlan()!.incomingBooking.endUtc,
                      res
                    );
                    @if (emPos) {
                      @if (emPos.turnoverWidthPct > 0) {
                        <div
                          class="turnover-bar"
                          [style.left.%]="emPos.turnoverLeftPct"
                          [style.width.%]="emPos.turnoverWidthPct"
                        >
                          @if (res.type === 'EQUIPMENT' && emPos.turnoverWidthPct > 3.2) {
                            <span class="turnover-text">turnover</span>
                          }
                        </div>
                      }
                      <div
                        class="slot-bar priority-emergency slot-proposed"
                        [style.left.%]="emPos.leftPct"
                        [style.width.%]="emPos.widthPct"
                      >
                        <span class="slot-label">{{ whatIfPlan()!.incomingBooking.procedure }}</span>
                      </div>
                    }
                  }

                  <!-- Dragged Preview Bar -->
                  @if (drag() && dragUsesResource(res.id)) {
                    @let d = drag()!;
                    @let dPos = barPositionMs(d.proposedStartMs, d.proposedEndMs, res);
                    @let check = dragCheckForResource(res.id);
                    @if (dPos) {
                      <div
                        class="slot-bar drag-preview"
                        [class.priority-emergency]="d.booking.priority === 'EMERGENCY'"
                        [class.priority-urgent]="d.booking.priority === 'URGENT'"
                        [class.priority-elective]="d.booking.priority === 'ELECTIVE'"
                        [class.drag-invalid]="check && !check.ok"
                        [class.drag-valid]="!check || check.ok"
                        [style.left.%]="dPos.leftPct"
                        [style.width.%]="dPos.widthPct"
                      >
                        <span class="slot-label">
                          {{ d.booking.procedure }} · {{ formatTimeMs(d.proposedStartMs) }}
                        </span>
                      </div>

                      <!-- Floating Conflict Tooltip on first failing resource row -->
                      @if (firstFailedCheckId() === res.id && check && !check.ok) {
                        <div
                          class="drag-tooltip"
                          [style.left.%]="Math.min(Math.max(dPos.leftPct + dPos.widthPct, 12), 70)"
                        >
                          <div class="tooltip-title">Can't drop here</div>
                          <div class="tooltip-body">
                            {{ res.name }} is busy until {{ formatTimeMs(check.busyUntilMs!) }}.
                            {{ check.conflictProcedure }} ends
                            {{ formatTimeMs(check.conflictEndsAtMs!) }} and the
                            {{ res.type.toLowerCase() }} needs a {{ res.turnoverMinutes }} min turnover.
                          </div>
                          @if (d.validation.nextValidStartMs !== null) {
                            <div class="tooltip-next">
                              Next valid start: <strong>{{ formatTimeMs(d.validation.nextValidStartMs) }}</strong>
                            </div>
                          }
                        </div>
                      }
                    }
                  }
                </div>
              </div>
            }
          }
        </div>
      </section>

      <!-- RIGHT SIDEBAR -->
      <aside class="sidebar">
        <!-- MODE 1: DRAG RESCHEDULE VALIDATION -->
        @if (drag()) {
          @let d = drag()!;
          <div class="card side-card move-card">
            <h2 class="side-title">Move {{ d.booking.procedure }}</h2>
            <p class="move-subtitle tabular">
              {{ formatTimeMs(d.origStartMs) }}–{{ formatTimeMs(d.origEndMs) }} →
              {{ formatTimeMs(d.proposedStartMs) }}–{{ formatTimeMs(d.proposedEndMs) }} ·
              {{ d.proposedTheatreId }}
            </p>

            <div class="section-caption">Checks per resource</div>
            <div class="check-list">
              @for (c of d.validation.checks; track c.resourceId) {
                <div class="check-item" [class.check-fail]="!c.ok">
                  <span class="check-icon">{{ c.ok ? '✓' : '✕' }}</span>
                  <div class="check-info">
                    <div class="check-name">{{ c.resourceName }}</div>
                    <div class="check-detail">
                      @if (c.ok) {
                        {{ c.resourceType === 'EQUIPMENT' ? 'Sterile' : 'Free' }}
                        for window (turnover {{ c.turnoverMinutes }} min)
                      } @else {
                        {{ c.reason }}
                      }
                    </div>
                  </div>
                </div>
              }
            </div>

            <div class="rule-note">
              Checks run in the browser with the same rules the server uses. The server re-checks when you drop.
            </div>

            <div class="side-actions">
              <button class="btn btn-outline" type="button" (click)="cancelDrag()">
                Cancel
              </button>
              @if (d.validation.valid) {
                <button
                  class="btn btn-teal"
                  type="button"
                  [disabled]="submitting()"
                  (click)="commitDragMove()"
                >
                  Confirm move
                </button>
              } @else if (d.validation.nextValidStartMs !== null) {
                <button
                  class="btn btn-teal"
                  type="button"
                  [disabled]="submitting()"
                  (click)="snapDragToValid()"
                >
                  Snap to {{ formatTimeMs(d.validation.nextValidStartMs) }}
                </button>
              }
            </div>
          </div>
        } @else if (whatIfActive()) {
          <!-- MODE 2: EMERGENCY WHAT-IF PREVIEW -->
          <div class="card side-card">
            <div class="side-header-row">
              <h2 class="side-title">What-if preview</h2>
              <span class="dryrun-pill">Dry run · nothing saved</span>
            </div>

            @if (whatIfError()) {
              <div class="alert-red">{{ whatIfError() }}</div>
            }

            @if (whatIfPlan(); as plan) {
              <div class="em-summary">
                <div class="em-sum-top">
                  <strong>{{ plan.incomingBooking.procedure }}</strong>
                  <span class="badge-em">● Emergency</span>
                </div>
                <div class="em-sum-meta tabular">
                  {{ formatTime(plan.incomingBooking.startUtc) }}–{{ formatTime(plan.incomingBooking.endUtc) }}
                  · {{ resourceName(plan.incomingBooking.resources.theatreId) }},
                  {{ resourceName(plan.incomingBooking.resources.surgeonId) }},
                  {{ resourceName(plan.incomingBooking.resources.anaesthetistId) }},
                  {{ resourceName(plan.incomingBooking.resources.equipmentId) }}
                </div>
              </div>

              <div class="move-count-label">
                {{ plan.flatMoves.length }}
                {{ plan.flatMoves.length === 1 ? 'booking' : 'bookings' }} would move
              </div>

              @if (plan.moves.length === 0) {
                <div class="empty-muted">No existing bookings need to move.</div>
              } @else {
                <div class="cascade-tree">
                  @for (m of plan.moves; track m.bookingId) {
                    <ng-container *ngTemplateOutlet="moveNode; context: { $implicit: m }" />
                  }
                </div>
              }

              <div class="metrics-row">
                <div class="metric-box">
                  <div class="metric-label">Cascade depth</div>
                  <div class="metric-val">
                    <strong>{{ plan.cascadeDepth }}</strong>
                    <span class="metric-sub">of {{ plan.maxDepth }} max</span>
                  </div>
                </div>
                <div class="metric-box" [class.metric-warn]="plan.manualActionCount > 0">
                  <div class="metric-label">Need manual action</div>
                  <div class="metric-val">
                    <strong>{{ plan.manualActionCount }}</strong>
                  </div>
                </div>
              </div>

              <div class="plan-meta mono">
                {{ plan.planId }} · valid for ledger seq {{ plan.ledgerSeq.toLocaleString() }}
              </div>

              <div class="side-actions">
                <button class="btn btn-outline" type="button" (click)="closeWhatIf()">
                  Discard
                </button>
                <button
                  class="btn btn-red"
                  type="button"
                  [disabled]="submitting()"
                  (click)="confirmEmergency()"
                >
                  Confirm emergency · move {{ plan.flatMoves.length }}
                </button>
              </div>
            } @else if (whatIfLoading()) {
              <div class="empty-muted">Simulating cascade...</div>
            }
          </div>
        } @else {
          <!-- MODE 3: DEFAULT LIVE SIDEBAR -->
          <!-- Active Hold Card -->
          @if (state.activeHold(); as hold) {
            <div class="card side-card">
              <div class="side-header-row">
                <h2 class="side-title">Active hold</h2>
                <span class="badge-priority" [class]="'prio-' + hold.priority.toLowerCase()">
                  ● {{ hold.priority | titlecase }}
                </span>
              </div>
              <div class="hold-proc">{{ hold.procedure }}</div>
              <div class="hold-meta tabular">
                {{ resourceName(hold.resources.theatreId) }},
                {{ resourceName(hold.resources.surgeonId) }},
                {{ resourceName(hold.resources.anaesthetistId) }},
                {{ resourceName(hold.resources.equipmentId) }}
              </div>
              <div class="hold-meta tabular">
                {{ formatTime(hold.startUtc) }}–{{ formatTime(hold.endUtc) }},
                turnover until {{ holdTurnoverEnd(hold) }}
              </div>

              <div class="countdown-row">
                <span class="countdown-big tabular">{{ holdRemainingText(hold) }}</span>
                <span class="countdown-sub">left to confirm</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill" [style.width.%]="holdRemainingPct(hold)"></div>
              </div>

              <div class="side-actions">
                <button
                  class="btn btn-teal flex-1"
                  type="button"
                  [disabled]="submitting()"
                  (click)="confirmHold(hold)"
                >
                  Confirm booking
                </button>
                <button
                  class="btn btn-outline"
                  type="button"
                  [disabled]="submitting()"
                  (click)="releaseHold(hold)"
                >
                  Release
                </button>
              </div>
            </div>
          }

          <!-- Selected Booking Quick Inspector -->
          @if (selectedBooking(); as sel) {
            <div class="card side-card">
              <div class="side-header-row">
                <h2 class="side-title">{{ sel.procedure }}</h2>
                <button type="button" class="close-x" (click)="selectedBooking.set(null)">×</button>
              </div>
              <div class="hold-meta tabular">
                {{ sel.priority | titlecase }} · {{ sel.status }}
              </div>
              <div class="hold-meta tabular">
                {{ formatShort(sel.startUtc) }} {{ formatTime(sel.startUtc) }}–{{ formatTime(sel.endUtc) }}
              </div>
              <div class="hold-meta">
                {{ resourceName(sel.resources.theatreId) }} ·
                {{ resourceName(sel.resources.surgeonId) }} ·
                {{ resourceName(sel.resources.anaesthetistId) }} ·
                {{ resourceName(sel.resources.equipmentId) }}
              </div>
              <div class="tip-muted">Tip: drag the booking bar horizontally on the timeline to reschedule.</div>
              <div class="side-actions">
                <button
                  class="btn btn-outline btn-sm"
                  type="button"
                  [disabled]="submitting()"
                  (click)="cancelSelectedBooking(sel)"
                >
                  Cancel booking
                </button>
              </div>
            </div>
          }

          <!-- Day Summary Card -->
          <div class="card side-card">
            <h2 class="side-title">{{ isTodaySelected() ? 'Today' : formatShortDate(selectedDate()) }}</h2>
            <div class="stat-grid">
              <div class="stat-box">
                <div class="stat-num red">{{ dayStats().emergency }}</div>
                <div class="stat-lbl">Emergency</div>
              </div>
              <div class="stat-box">
                <div class="stat-num amber">{{ dayStats().urgent }}</div>
                <div class="stat-lbl">Urgent</div>
              </div>
              <div class="stat-box">
                <div class="stat-num blue">{{ dayStats().elective }}</div>
                <div class="stat-lbl">Elective</div>
              </div>
            </div>

            <div class="util-list">
              <div class="util-row">
                <span>Theatre OT-1 in use</span>
                <strong class="tabular">{{ dayStats().ot1Pct }}%</strong>
              </div>
              <div class="util-row">
                <span>Theatre OT-2 in use</span>
                <strong class="tabular">{{ dayStats().ot2Pct }}%</strong>
              </div>
              <div class="util-row" [class.warn-row]="state.manualActionBookings().length > 0">
                <span>Need manual action</span>
                <strong class="tabular">{{ state.manualActionBookings().length }}</strong>
              </div>
            </div>

            @if (state.manualActionBookings().length > 0) {
              <div class="manual-action-list">
                @for (mb of state.manualActionBookings(); track mb.id) {
                  <div class="manual-item">
                    <div>
                      <strong>{{ mb.procedure }}</strong>
                      <div class="manual-reason">{{ mb.manualActionReason || 'Needs manual rescheduling' }}</div>
                    </div>
                    <a routerLink="/bookings" class="btn btn-outline btn-xs">Resolve</a>
                  </div>
                }
              </div>
            }
          </div>

          <!-- Live Activity Card -->
          <div class="card side-card">
            <h2 class="side-title">Live activity</h2>
            <div class="activity-list">
              @for (ev of recentAuditEvents(); track ev.seq) {
                <div class="activity-item">
                  <div class="activity-title">{{ ev.title }}</div>
                  <div class="activity-meta tabular">
                    {{ formatTime(ev.createdAtUtc) }} · seq {{ ev.seq.toLocaleString() }}
                  </div>
                </div>
              } @empty {
                <div class="empty-muted">No recent events yet.</div>
              }
            </div>
          </div>
        }
      </aside>
    </div>

    <ng-template #moveNode let-m>
      <div class="cascade-node">
        <div class="cascade-card" [class.manual-card]="m.needsManualAction">
          <div class="cascade-top">
            <strong>{{ m.procedure }}</strong>
            <span class="badge-priority" [class]="'prio-' + m.priority.toLowerCase()">
              ● {{ m.priority | titlecase }}
            </span>
          </div>
          <div class="cascade-route tabular">
            @if (m.needsManualAction || !m.toStartUtc) {
              {{ m.fromTheatreId }} {{ formatTime(m.fromStartUtc) }} → <strong>NEEDS MANUAL ACTION</strong>
            } @else if (isSameHospitalDay(m.fromStartUtc, m.toStartUtc)) {
              {{ m.fromTheatreId }} {{ formatTime(m.fromStartUtc) }} →
              {{ m.toTheatreId }} {{ formatTime(m.toStartUtc) }}
            } @else {
              {{ formatShort(m.fromStartUtc) }} {{ formatTime(m.fromStartUtc) }} →
              <strong>{{ formatShort(m.toStartUtc) }} {{ formatTime(m.toStartUtc) }}</strong>
            }
          </div>
          <div class="cascade-reason">{{ m.reason }}</div>
        </div>

        @if (m.children && m.children.length > 0) {
          <div class="cascade-children">
            @for (child of m.children; track child.bookingId) {
              <ng-container *ngTemplateOutlet="moveNode; context: { $implicit: child }" />
            }
          </div>
        }
      </div>
    </ng-template>
  `,
  styles: [
    `
      .timeline-layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 340px;
        gap: 18px;
        align-items: start;
      }

      @media (max-width: 1120px) {
        .timeline-layout {
          grid-template-columns: 1fr;
        }
      }

      .timeline-card {
        padding: 16px 18px 18px;
        overflow: visible;
      }

      .card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px;
        margin-bottom: 14px;
      }

      .header-left {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 18px;
      }

      .date-nav {
        display: inline-flex;
        align-items: center;
        gap: 8px;
      }

      .icon-btn {
        width: 28px;
        height: 28px;
        border-radius: 7px;
        border: 1px solid #d4dde0;
        background: #fff;
        color: var(--text);
        font-size: 16px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }

      .icon-btn:hover {
        background: #f3f6f7;
      }

      .page-title {
        margin: 0;
        font-size: 17px;
        font-weight: 700;
        letter-spacing: -0.01em;
      }

      .btn-sm {
        padding: 5px 10px;
        font-size: 12px;
      }

      .btn-xs {
        padding: 4px 8px;
        font-size: 11px;
      }

      .legend {
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 12px;
        font-size: 12px;
        color: var(--muted);
      }

      .legend-item {
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }

      .dot {
        width: 10px;
        height: 7px;
        border-radius: 3px;
      }
      .dot.emergency {
        background: var(--emergency);
      }
      .dot.urgent {
        background: var(--urgent);
      }
      .dot.elective {
        background: var(--elective);
      }

      .swatch {
        width: 12px;
        height: 10px;
        border-radius: 3px;
        display: inline-block;
      }
      .hold-swatch {
        background: var(--hold-bg);
        border: 1px dashed var(--elective);
      }
      .turn-swatch {
        background: var(--turnover-bg);
        border: 1px solid #cbd5d9;
      }
      .ghost-swatch {
        border: 1px dashed #94a3b8;
        background: transparent;
      }
      .proposed-swatch {
        border: 2px dashed #0f1f24;
        background: rgba(44, 106, 160, 0.15);
      }

      .header-actions {
        display: flex;
        align-items: center;
        gap: 8px;
      }

      .header-actions a {
        text-decoration: none;
      }

      .whatif-controls {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        padding: 10px 12px;
        background: #f8fafb;
        border: 1px solid var(--border);
        border-radius: 8px;
        margin-bottom: 12px;
      }

      .wf-field {
        display: flex;
        flex-direction: column;
        gap: 3px;
        flex: 1 1 140px;
        font-size: 11px;
        color: var(--muted);
        font-weight: 600;
      }
      .wf-field.wf-sm {
        flex: 0 1 115px;
      }
      .wf-field.wf-xs {
        flex: 0 1 95px;
      }
      .wf-field input,
      .wf-field select {
        height: 30px;
        padding: 0 8px;
        border: 1px solid #cbd5d9;
        border-radius: 6px;
        font-size: 12px;
        background: #fff;
        color: var(--text);
      }

      .inline-error {
        display: flex;
        align-items: center;
        justify-content: space-between;
        background: #fef2f2;
        border: 1px solid #fecaca;
        color: #991b1b;
        border-radius: 8px;
        padding: 8px 12px;
        margin-bottom: 10px;
        font-size: 12px;
        font-weight: 500;
      }

      .close-x {
        border: none;
        background: transparent;
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
        color: inherit;
      }

      /* GRID */
      .grid-wrap {
        border-top: 1px solid var(--border);
        user-select: none;
      }

      .axis-row,
      .group-header-row,
      .resource-row {
        display: grid;
        grid-template-columns: 128px minmax(0, 1fr);
      }

      .axis-row {
        height: 30px;
        border-bottom: 1px solid var(--border);
      }

      .label-col {
        padding: 0 10px 0 4px;
        display: flex;
        align-items: center;
      }

      .track-col {
        position: relative;
        overflow: visible;
      }

      .axis-track {
        height: 30px;
      }

      .hour-tick {
        position: absolute;
        top: 0;
        bottom: 0;
        border-left: 1px solid #eef2f4;
      }

      .hour-label {
        position: absolute;
        top: 7px;
        left: -16px;
        font-size: 11px;
        color: var(--muted);
      }

      .now-pill {
        position: absolute;
        top: 6px;
        transform: translateX(-50%);
        background: #db2777;
        color: #fff;
        font-size: 10px;
        font-weight: 700;
        padding: 1px 6px;
        border-radius: 4px;
        z-index: 15;
      }

      .now-line {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 1.5px;
        background: #db2777;
        z-index: 12;
        pointer-events: none;
      }

      .group-header-row {
        height: 24px;
        background: #f8fafb;
        border-bottom: 1px solid #edf2f4;
      }

      .group-title {
        font-size: 11px;
        font-weight: 600;
        color: var(--muted);
      }

      .resource-row {
        height: 46px;
        border-bottom: 1px solid #edf2f4;
      }

      .res-label {
        gap: 6px;
        border-right: 1px solid #e6ecee;
      }

      .res-name {
        font-weight: 600;
        font-size: 12.5px;
        color: var(--text);
      }

      .res-sub {
        font-size: 11px;
        color: var(--muted);
      }

      .res-track {
        background: #ffffff;
      }

      .grid-line {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 1px;
        background: #f1f5f7;
        pointer-events: none;
      }

      .turnover-bar {
        position: absolute;
        top: 8px;
        bottom: 8px;
        background: var(--turnover-bg);
        border-radius: 0 6px 6px 0;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 2;
        pointer-events: none;
        transition: left 0.45s cubic-bezier(0.22, 1, 0.36, 1), width 0.35s ease;
      }

      .turnover-text {
        font-size: 10px;
        color: #5c6f75;
        font-weight: 500;
      }

      .slot-bar {
        position: absolute;
        top: 7px;
        bottom: 7px;
        border-radius: 6px;
        color: #fff;
        font-size: 11.5px;
        font-weight: 600;
        padding: 0 9px;
        display: flex;
        align-items: center;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        z-index: 4;
        cursor: pointer;
        box-shadow: 0 1px 2px rgba(15, 31, 36, 0.12);
        transition: left 0.45s cubic-bezier(0.22, 1, 0.36, 1),
          width 0.35s ease,
          transform 0.15s ease,
          box-shadow 0.2s ease;
      }

      .slot-bar.draggable {
        cursor: grab;
      }
      .slot-bar.draggable:active {
        cursor: grabbing;
      }

      .slot-label {
        overflow: hidden;
        text-overflow: ellipsis;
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

      .slot-hold {
        background: var(--hold-bg);
        color: #1e4068;
        border: 1.5px dashed var(--elective);
        box-shadow: none;
      }

      .slot-ghost {
        background: transparent !important;
        color: var(--muted) !important;
        border: 1.5px dashed #94a3b8;
        box-shadow: none;
        z-index: 3;
      }

      .slot-proposed {
        border: 2px dashed #0f1f24;
        z-index: 8;
        box-shadow: 0 2px 8px rgba(10, 38, 38, 0.18);
      }

      .slot-selected {
        outline: 2px solid #0a2626;
        outline-offset: 1px;
      }

      .slot-recently-moved {
        box-shadow: 0 0 0 3px rgba(20, 184, 166, 0.45);
      }

      .drag-preview {
        z-index: 20;
        transition: none;
        box-shadow: 0 6px 16px rgba(15, 31, 36, 0.22);
      }
      .drag-valid {
        border: 2px solid #16a34a;
      }
      .drag-invalid {
        border: 2px solid #dc2626;
      }

      .drag-tooltip {
        position: absolute;
        top: 42px;
        transform: translateX(-15%);
        background: #0f252b;
        color: #f8fafc;
        border-radius: 8px;
        padding: 10px 12px;
        width: 260px;
        z-index: 30;
        box-shadow: 0 10px 25px rgba(10, 38, 38, 0.3);
        pointer-events: none;
        font-size: 11.5px;
        line-height: 1.4;
      }
      .tooltip-title {
        font-weight: 700;
        margin-bottom: 3px;
        color: #ffffff;
      }
      .tooltip-body {
        color: #cbd5e1;
      }
      .tooltip-next {
        margin-top: 6px;
        color: #f8fafc;
      }

      .cross-day-pill {
        position: absolute;
        left: 6px;
        top: 10px;
        background: #ffffff;
        border: 1px solid #94a3b8;
        border-radius: 5px;
        padding: 2px 8px;
        font-size: 11px;
        font-weight: 600;
        color: var(--text);
        z-index: 7;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
      }

      /* SIDEBAR */
      .sidebar {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .side-card {
        padding: 16px;
      }

      .side-header-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 8px;
      }

      .side-title {
        margin: 0 0 8px;
        font-size: 15px;
        font-weight: 700;
      }

      .side-header-row .side-title {
        margin-bottom: 0;
      }

      .badge-priority {
        font-size: 11px;
        font-weight: 600;
        padding: 3px 9px;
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

      .hold-proc {
        font-weight: 600;
        font-size: 13.5px;
        margin-bottom: 2px;
      }
      .hold-meta {
        font-size: 12px;
        color: var(--muted);
        margin-bottom: 2px;
      }

      .countdown-row {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        margin: 12px 0 6px;
      }

      .countdown-big {
        font-size: 28px;
        font-weight: 700;
        letter-spacing: -0.02em;
      }

      .countdown-sub {
        font-size: 12px;
        color: var(--muted);
      }

      .progress-track {
        height: 4px;
        border-radius: 999px;
        background: #e2e8ea;
        overflow: hidden;
        margin-bottom: 14px;
      }

      .progress-fill {
        height: 100%;
        background: var(--teal);
        transition: width 0.5s linear;
      }

      .side-actions {
        display: flex;
        gap: 8px;
        margin-top: 12px;
      }

      .flex-1 {
        flex: 1;
      }

      .stat-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
        margin-bottom: 12px;
      }

      .stat-box {
        background: #f4f7f8;
        border-radius: 8px;
        padding: 10px 8px;
      }

      .stat-num {
        font-size: 22px;
        font-weight: 700;
        line-height: 1.1;
      }
      .stat-num.red {
        color: var(--emergency);
      }
      .stat-num.amber {
        color: var(--urgent);
      }
      .stat-num.blue {
        color: var(--elective);
      }

      .stat-lbl {
        font-size: 11px;
        color: var(--muted);
        margin-top: 2px;
      }

      .util-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }

      .util-row {
        display: flex;
        justify-content: space-between;
        font-size: 12.5px;
        color: var(--muted);
      }

      .util-row strong {
        color: var(--text);
      }

      .util-row.warn-row strong {
        color: var(--emergency);
      }

      .manual-action-list {
        margin-top: 10px;
        padding-top: 10px;
        border-top: 1px solid var(--border);
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .manual-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: #fef2f2;
        border: 1px solid #fecaca;
        border-radius: 7px;
        padding: 8px;
        font-size: 12px;
      }
      .manual-reason {
        font-size: 11px;
        color: #991b1b;
      }

      .activity-list {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      .activity-title {
        font-weight: 600;
        font-size: 12.5px;
      }

      .activity-meta {
        font-size: 11.5px;
        color: var(--muted);
      }

      .empty-muted {
        font-size: 12px;
        color: var(--muted);
        padding: 8px 0;
      }

      .tip-muted {
        font-size: 11.5px;
        color: var(--muted);
        margin-top: 8px;
      }

      /* Move validation panel */
      .move-subtitle {
        margin: 0 0 12px;
        color: var(--muted);
        font-size: 12.5px;
      }

      .section-caption {
        font-size: 11.5px;
        color: var(--muted);
        margin-bottom: 8px;
        font-weight: 600;
      }

      .check-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .check-item {
        display: flex;
        gap: 10px;
        padding: 9px 10px;
        border-radius: 8px;
        background: #f4f7f8;
        font-size: 12px;
      }

      .check-item.check-fail {
        background: #fef2f2;
        border: 1px solid #fecaca;
      }

      .check-icon {
        font-weight: 800;
        color: #16a34a;
      }
      .check-fail .check-icon {
        color: var(--emergency);
      }

      .check-name {
        font-weight: 700;
      }
      .check-detail {
        font-size: 11.5px;
        color: var(--muted);
      }
      .check-fail .check-detail {
        color: #991b1b;
      }

      .rule-note {
        margin-top: 12px;
        padding: 10px;
        border: 1px dashed #cbd5d9;
        border-radius: 8px;
        font-size: 11.5px;
        color: var(--muted);
      }

      /* What-If Preview Sidebar */
      .dryrun-pill {
        background: #dcfce7;
        color: #166534;
        font-size: 11px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 999px;
      }

      .alert-red {
        background: #fef2f2;
        border: 1px solid #fecaca;
        color: #991b1b;
        border-radius: 8px;
        padding: 9px 10px;
        font-size: 12px;
        margin-bottom: 10px;
      }

      .em-summary {
        background: #fef2f2;
        border: 1px solid #fecaca;
        border-radius: 8px;
        padding: 10px 12px;
        margin-bottom: 12px;
      }
      .em-sum-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 3px;
      }
      .badge-em {
        color: var(--emergency);
        font-size: 11.5px;
        font-weight: 600;
      }
      .em-sum-meta {
        font-size: 11.5px;
        color: var(--muted);
      }

      .move-count-label {
        font-size: 12px;
        color: var(--muted);
        font-weight: 600;
        margin-bottom: 8px;
      }

      .cascade-tree {
        display: flex;
        flex-direction: column;
        gap: 8px;
        margin-bottom: 12px;
      }

      .cascade-card {
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 9px 11px;
        background: #fff;
      }
      .cascade-card.manual-card {
        background: #fffbeb;
        border-color: #fde68a;
      }

      .cascade-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 3px;
      }
      .cascade-route {
        font-size: 12px;
        font-weight: 600;
      }
      .cascade-reason {
        font-size: 11.5px;
        color: var(--muted);
        margin-top: 2px;
      }

      .cascade-children {
        margin-top: 6px;
        padding-left: 12px;
        border-left: 2px solid #e2e8ea;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }

      .metrics-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-bottom: 10px;
      }

      .metric-box {
        background: #f4f7f8;
        border-radius: 8px;
        padding: 9px 11px;
      }
      .metric-box.metric-warn {
        background: #fef2f2;
      }
      .metric-label {
        font-size: 11px;
        color: var(--muted);
      }
      .metric-val {
        font-size: 18px;
        margin-top: 2px;
      }
      .metric-sub {
        font-size: 12px;
        color: var(--muted);
        font-weight: 400;
        margin-left: 4px;
      }

      .plan-meta {
        font-size: 11px;
        color: var(--muted);
        margin-bottom: 4px;
      }
    `,
  ],
})
export class TimelinePageComponent {
  readonly state = inject(BrokerStateService);
  protected readonly Math = Math;

  @ViewChild('trackRef') trackRef?: ElementRef<HTMLDivElement>;

  readonly selectedDate = signal<string>(
    getHospitalDateString(Date.now(), HOSPITAL_TIMEZONE)
  );
  readonly selectedBooking = signal<Booking | null>(null);
  readonly submitting = signal<boolean>(false);
  readonly actionError = signal<string | null>(null);

  // Drag state
  readonly drag = signal<DragSession | null>(null);

  // What-If Emergency state
  readonly whatIfActive = signal<boolean>(false);
  readonly whatIfLoading = signal<boolean>(false);
  readonly whatIfError = signal<string | null>(null);
  readonly whatIfPlan = signal<CascadePlan | null>(null);

  readonly emProcedure = signal<string>('Aneurysm repair');
  readonly emStartTime = signal<string>('09:30');
  readonly emDurationMin = signal<number>(150);
  readonly emTheatreId = signal<string>('OT-1');
  readonly emSurgeonId = signal<string>('SURG-MEHTA');
  readonly emAnaesthetistId = signal<string>('ANES-KULKARNI');
  readonly emEquipmentId = signal<string>('KIT-A');

  // Timeline window: 06:30 to 19:30 (780 minutes)
  readonly dayStartMs = computed(() =>
    hospitalLocalToUtcMs(this.selectedDate(), '06:30', HOSPITAL_TIMEZONE)
  );
  readonly dayEndMs = computed(() =>
    hospitalLocalToUtcMs(this.selectedDate(), '19:30', HOSPITAL_TIMEZONE)
  );

  readonly hourTicks = Array.from({ length: 13 }, (_, idx) => {
    const hour = 7 + idx;
    const minsFromStart = hour * 60 - 390; // 06:30 = 390
    return {
      label: `${String(hour).padStart(2, '0')}:00`,
      pct: (minsFromStart / 780) * 100,
    };
  });

  readonly formattedSelectedDate = computed(() =>
    formatDateLong(this.dayStartMs() + 6 * 3600_000, HOSPITAL_TIMEZONE)
  );

  readonly isTodaySelected = computed(
    () =>
      this.selectedDate() ===
      getHospitalDateString(this.state.nowMs(), HOSPITAL_TIMEZONE)
  );

  readonly nowLinePct = computed<number | null>(() => {
    if (!this.isTodaySelected()) return null;
    const now = this.state.nowMs();
    const start = this.dayStartMs();
    const end = this.dayEndMs();
    if (now < start || now > end) return null;
    return ((now - start) / (end - start)) * 100;
  });

  readonly nowLabel = computed(() =>
    formatTimeHHMM(this.state.nowMs(), HOSPITAL_TIMEZONE)
  );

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

  readonly resourceGroups = computed<
    Array<{ title: string; type: ResourceType; items: Resource[] }>
  >(() => [
    { title: 'Theatres', type: 'THEATRE', items: this.theatres() },
    { title: 'Surgeons', type: 'SURGEON', items: this.surgeons() },
    { title: 'Anaesthetists', type: 'ANAESTHETIST', items: this.anaesthetists() },
    { title: 'Equipment', type: 'EQUIPMENT', items: this.equipmentList() },
  ]);

  readonly dayBookings = computed(() => {
    const start = this.dayStartMs();
    const end = this.dayEndMs();
    const now = this.state.nowMs();
    return this.state.bookings().filter((b) => {
      if (b.status === 'CANCELLED' || b.status === 'EXPIRED' || b.status === 'NEEDS_MANUAL_ACTION') {
        return false;
      }
      if (b.status === 'HOLD' && b.expiresAtUtc && Date.parse(b.expiresAtUtc) <= now) {
        return false;
      }
      const bStart = Date.parse(b.startUtc);
      const bEnd = Date.parse(b.endUtc) + 45 * 60_000;
      return bStart < end && bEnd > start;
    });
  });

  readonly dayStats = computed(() => {
    const list = this.dayBookings();
    const emergency = list.filter((b) => b.priority === 'EMERGENCY').length;
    const urgent = list.filter((b) => b.priority === 'URGENT').length;
    const elective = list.filter((b) => b.priority === 'ELECTIVE').length;

    const shiftWindowMs = 11 * 60 * 60 * 1000; // 08:00-19:00 clinical day
    const calcPct = (theatreId: string) => {
      let busyMs = 0;
      for (const b of list) {
        if (b.resources.theatreId !== theatreId) continue;
        busyMs += Date.parse(b.endUtc) - Date.parse(b.startUtc) + 30 * 60_000;
      }
      return Math.min(100, Math.round((busyMs / shiftWindowMs) * 100));
    };

    return {
      emergency,
      urgent,
      elective,
      ot1Pct: calcPct('OT-1'),
      ot2Pct: calcPct('OT-2'),
    };
  });

  readonly recentAuditEvents = computed(() =>
    this.state.auditEvents().slice(0, 6)
  );

  readonly whatIfMoveMap = computed(() => {
    const map = new Map<string, Omit<CascadeMove, 'children'>>();
    const plan = this.whatIfPlan();
    if (!this.whatIfActive() || !plan) return map;
    for (const m of plan.flatMoves) {
      map.set(m.bookingId, m);
    }
    return map;
  });

  readonly firstFailedCheckId = computed<string | null>(() => {
    const d = this.drag();
    if (!d || d.validation.valid) return null;
    const failed = d.validation.checks.find((c) => !c.ok);
    return failed?.resourceId ?? null;
  });

  shiftDay(delta: number): void {
    const cur = hospitalLocalToUtcMs(this.selectedDate(), '12:00', HOSPITAL_TIMEZONE);
    const next = cur + delta * 24 * 60 * 60 * 1000;
    this.selectedDate.set(getHospitalDateString(next, HOSPITAL_TIMEZONE));
    if (this.whatIfActive()) {
      void this.runWhatIf();
    }
  }

  goToday(): void {
    this.selectedDate.set(getHospitalDateString(Date.now(), HOSPITAL_TIMEZONE));
    if (this.whatIfActive()) {
      void this.runWhatIf();
    }
  }

  bookingsForResource(resourceId: string): Booking[] {
    return this.dayBookings().filter((b) => {
      const r = b.resources;
      return (
        r.theatreId === resourceId ||
        r.surgeonId === resourceId ||
        r.anaesthetistId === resourceId ||
        r.equipmentId === resourceId
      );
    });
  }

  barPosition(startUtc: string, endUtc: string, res: Resource) {
    return this.barPositionMs(Date.parse(startUtc), Date.parse(endUtc), res);
  }

  barPositionMs(startMs: number, endMs: number, res: Resource) {
    const winStart = this.dayStartMs();
    const winEnd = this.dayEndMs();
    const span = winEnd - winStart;
    const turnoverMs = getTurnoverMs(res);

    if (endMs + turnoverMs <= winStart || startMs >= winEnd) {
      return null;
    }

    const clampedStart = Math.max(startMs, winStart);
    const clampedEnd = Math.min(endMs, winEnd);
    const leftPct = ((clampedStart - winStart) / span) * 100;
    const widthPct = Math.max(0.8, ((clampedEnd - clampedStart) / span) * 100);

    const turnStart = Math.max(endMs, winStart);
    const turnEnd = Math.min(endMs + turnoverMs, winEnd);
    const turnoverLeftPct = ((turnStart - winStart) / span) * 100;
    const turnoverWidthPct =
      turnEnd > turnStart ? ((turnEnd - turnStart) / span) * 100 : 0;

    return { leftPct, widthPct, turnoverLeftPct, turnoverWidthPct };
  }

  barTooltip(b: Booking): string {
    return `${b.procedure} (${b.priority}) · ${formatTimeHHMM(Date.parse(b.startUtc))}–${formatTimeHHMM(Date.parse(b.endUtc))}`;
  }

  // Drag-to-reschedule handlers
  onBarPointerDown(ev: PointerEvent, booking: Booking): void {
    if (ev.button !== 0 || booking.status !== 'CONFIRMED' || this.whatIfActive()) {
      return;
    }
    const trackEl = this.trackRef?.nativeElement;
    if (!trackEl) return;
    const rect = trackEl.getBoundingClientRect();
    const origStartMs = Date.parse(booking.startUtc);
    const origEndMs = Date.parse(booking.endUtc);

    const validation = validateBookingPlacement({
      startMs: origStartMs,
      endMs: origEndMs,
      resources: booking.resources,
      resourceMap: this.state.resourceMap(),
      existingSlots: this.state.activeSlots(),
      excludeBookingId: booking.id,
      nowMs: this.state.nowMs(),
    });

    this.drag.set({
      booking,
      origStartMs,
      origEndMs,
      origTheatreId: booking.resources.theatreId,
      proposedStartMs: origStartMs,
      proposedEndMs: origEndMs,
      proposedTheatreId: booking.resources.theatreId,
      startClientX: ev.clientX,
      trackWidth: Math.max(rect.width, 300),
      active: false,
      validation,
    });
  }

  @HostListener('window:pointermove', ['$event'])
  onWindowPointerMove(ev: PointerEvent): void {
    const d = this.drag();
    if (!d) return;

    const dx = ev.clientX - d.startClientX;
    if (!d.active && Math.abs(dx) < 5) {
      return;
    }

    const spanMs = this.dayEndMs() - this.dayStartMs();
    const deltaMs = (dx / d.trackWidth) * spanMs;
    const durationMs = d.origEndMs - d.origStartMs;
    const proposedStartMs = snapToCellStart(d.origStartMs + deltaMs);
    const proposedEndMs = proposedStartMs + durationMs;

    // Check if pointer hovers over a different theatre row
    let proposedTheatreId = d.proposedTheatreId;
    const targetEl = document.elementFromPoint(ev.clientX, ev.clientY);
    const rowEl = targetEl?.closest?.('[data-theatre-id]') as HTMLElement | null;
    if (rowEl?.dataset['theatreId']) {
      proposedTheatreId = rowEl.dataset['theatreId'];
    }

    const proposedResources = {
      ...d.booking.resources,
      theatreId: proposedTheatreId,
    };

    const validation = validateBookingPlacement({
      startMs: proposedStartMs,
      endMs: proposedEndMs,
      resources: proposedResources,
      resourceMap: this.state.resourceMap(),
      existingSlots: this.state.activeSlots(),
      excludeBookingId: d.booking.id,
      nowMs: this.state.nowMs(),
    });

    this.drag.set({
      ...d,
      active: true,
      proposedStartMs,
      proposedEndMs,
      proposedTheatreId,
      validation,
    });
  }

  @HostListener('window:pointerup')
  onWindowPointerUp(): void {
    const d = this.drag();
    if (!d) return;

    if (!d.active) {
      this.drag.set(null);
      return;
    }

    const unchanged =
      d.proposedStartMs === d.origStartMs &&
      d.proposedTheatreId === d.origTheatreId;

    if (unchanged) {
      this.drag.set(null);
      return;
    }

    if (d.validation.valid) {
      void this.commitDragMove();
    }
    // If invalid, keep the Move panel open so user can inspect checks or click "Snap to HH:MM"
  }

  onBarClick(ev: MouseEvent, b: Booking): void {
    ev.stopPropagation();
    if (this.drag()?.active) return;
    this.selectedBooking.set(b);
  }

  dragUsesResource(resourceId: string): boolean {
    const d = this.drag();
    if (!d) return false;
    const r = { ...d.booking.resources, theatreId: d.proposedTheatreId };
    return (
      r.theatreId === resourceId ||
      r.surgeonId === resourceId ||
      r.anaesthetistId === resourceId ||
      r.equipmentId === resourceId
    );
  }

  dragCheckForResource(resourceId: string) {
    return this.drag()?.validation.checks.find((c) => c.resourceId === resourceId);
  }

  cancelDrag(): void {
    this.drag.set(null);
  }

  async snapDragToValid(): Promise<void> {
    const d = this.drag();
    if (!d || d.validation.nextValidStartMs === null) return;
    const durationMs = d.origEndMs - d.origStartMs;
    const nextStart = d.validation.nextValidStartMs;
    const nextEnd = nextStart + durationMs;
    const proposedResources = {
      ...d.booking.resources,
      theatreId: d.proposedTheatreId,
    };
    const validation = validateBookingPlacement({
      startMs: nextStart,
      endMs: nextEnd,
      resources: proposedResources,
      resourceMap: this.state.resourceMap(),
      existingSlots: this.state.activeSlots(),
      excludeBookingId: d.booking.id,
      nowMs: this.state.nowMs(),
    });
    this.drag.set({
      ...d,
      proposedStartMs: nextStart,
      proposedEndMs: nextEnd,
      validation,
    });
    if (validation.valid) {
      await this.commitDragMove();
    }
  }

  async commitDragMove(): Promise<void> {
    const d = this.drag();
    if (!d) return;
    this.submitting.set(true);
    this.actionError.set(null);
    try {
      await this.state.rescheduleBooking(d.booking.id, {
        startUtc: new Date(d.proposedStartMs).toISOString(),
        endUtc: new Date(d.proposedEndMs).toISOString(),
        theatreId: d.proposedTheatreId,
      });
      this.drag.set(null);
    } catch (err: unknown) {
      const msg =
        (err as { error?: { error?: string } })?.error?.error ??
        'Unable to reschedule booking';
      this.actionError.set(msg);
      this.drag.set(null);
    } finally {
      this.submitting.set(false);
    }
  }

  // What-If Emergency methods
  openWhatIf(): void {
    this.drag.set(null);
    this.selectedBooking.set(null);
    this.whatIfActive.set(true);
    void this.runWhatIf();
  }

  closeWhatIf(): void {
    this.whatIfActive.set(false);
    this.whatIfPlan.set(null);
    this.whatIfError.set(null);
  }

  async runWhatIf(): Promise<void> {
    if (!this.whatIfActive()) return;
    const startMs = hospitalLocalToUtcMs(
      this.selectedDate(),
      this.emStartTime(),
      HOSPITAL_TIMEZONE
    );
    const endMs = startMs + this.emDurationMin() * 60_000;
    this.whatIfLoading.set(true);
    this.whatIfError.set(null);
    try {
      const res = await this.state.dryRunEmergency({
        procedure: this.emProcedure().trim() || 'Emergency procedure',
        priority: 'EMERGENCY',
        startUtc: new Date(startMs).toISOString(),
        endUtc: new Date(endMs).toISOString(),
        resources: {
          theatreId: this.emTheatreId(),
          surgeonId: this.emSurgeonId(),
          anaesthetistId: this.emAnaesthetistId(),
          equipmentId: this.emEquipmentId(),
        },
      });
      this.whatIfPlan.set(res.plan);
    } catch (err: unknown) {
      const msg =
        (err as { error?: { error?: string } })?.error?.error ??
        'Simulation failed (conflict with equal/higher priority or depth > 5)';
      this.whatIfPlan.set(null);
      this.whatIfError.set(msg);
    } finally {
      this.whatIfLoading.set(false);
    }
  }

  async confirmEmergency(): Promise<void> {
    const plan = this.whatIfPlan();
    if (!plan) return;
    this.submitting.set(true);
    this.whatIfError.set(null);
    try {
      await this.state.createBooking({
        procedure: plan.incomingBooking.procedure,
        priority: 'EMERGENCY',
        startUtc: plan.incomingBooking.startUtc,
        endUtc: plan.incomingBooking.endUtc,
        resources: plan.incomingBooking.resources,
        allowPreempt: true,
      });
      this.closeWhatIf();
    } catch (err: unknown) {
      const msg =
        (err as { error?: { error?: string } })?.error?.error ??
        'Failed to confirm emergency booking';
      this.whatIfError.set(msg);
    } finally {
      this.submitting.set(false);
    }
  }

  whatIfUsesResource(resourceId: string): boolean {
    const r = this.whatIfPlan()?.incomingBooking.resources;
    if (!r) return false;
    return (
      r.theatreId === resourceId ||
      r.surgeonId === resourceId ||
      r.anaesthetistId === resourceId ||
      r.equipmentId === resourceId
    );
  }

  proposedMovesForResource(res: Resource) {
    const plan = this.whatIfPlan();
    if (!this.whatIfActive() || !plan) return [];
    const results: Array<{
      move: Omit<CascadeMove, 'children'>;
      pos: ReturnType<TimelinePageComponent['barPosition']>;
    }> = [];
    for (const m of plan.flatMoves) {
      if (m.needsManualAction || !m.toStartUtc || !m.toEndUtc || !m.toTheatreId) {
        continue;
      }
      const orig = this.state.bookings().find((b) => b.id === m.bookingId);
      if (!orig) continue;
      const updatedRes = { ...orig.resources, theatreId: m.toTheatreId };
      const uses =
        updatedRes.theatreId === res.id ||
        updatedRes.surgeonId === res.id ||
        updatedRes.anaesthetistId === res.id ||
        updatedRes.equipmentId === res.id;
      if (!uses) continue;
      if (
        getHospitalDateString(Date.parse(m.toStartUtc), HOSPITAL_TIMEZONE) !==
        this.selectedDate()
      ) {
        continue;
      }
      results.push({
        move: m,
        pos: this.barPosition(m.toStartUtc, m.toEndUtc, res),
      });
    }
    return results;
  }

  offDayMovesForResource(res: Resource): Array<Omit<CascadeMove, 'children'>> {
    const plan = this.whatIfPlan();
    if (!this.whatIfActive() || !plan) return [];
    if (res.type !== 'THEATRE') return [];
    return plan.flatMoves.filter((m) => {
      if (m.fromTheatreId !== res.id) return false;
      if (m.needsManualAction || !m.toStartUtc) return true;
      return (
        getHospitalDateString(Date.parse(m.toStartUtc), HOSPITAL_TIMEZONE) !==
        this.selectedDate()
      );
    });
  }

  // Hold & Booking actions
  async confirmHold(hold: Booking): Promise<void> {
    this.submitting.set(true);
    this.actionError.set(null);
    try {
      await this.state.confirmHold(hold.holdId ?? hold.id);
    } catch (err: unknown) {
      const msg =
        (err as { error?: { error?: string } })?.error?.error ??
        'Hold could not be confirmed';
      this.actionError.set(msg);
      await this.state.refreshAll();
    } finally {
      this.submitting.set(false);
    }
  }

  async releaseHold(hold: Booking): Promise<void> {
    this.submitting.set(true);
    this.actionError.set(null);
    try {
      await this.state.releaseHold(hold.holdId ?? hold.id);
    } catch (err: unknown) {
      const msg =
        (err as { error?: { error?: string } })?.error?.error ??
        'Hold could not be released';
      this.actionError.set(msg);
    } finally {
      this.submitting.set(false);
    }
  }

  async cancelSelectedBooking(b: Booking): Promise<void> {
    this.submitting.set(true);
    this.actionError.set(null);
    try {
      await this.state.cancelBooking(b.id);
      this.selectedBooking.set(null);
    } catch (err: unknown) {
      const msg =
        (err as { error?: { error?: string } })?.error?.error ??
        'Booking could not be cancelled';
      this.actionError.set(msg);
    } finally {
      this.submitting.set(false);
    }
  }

  // Formatting helpers
  resourceName(id: string): string {
    return this.state.resourceMap().get(id)?.name ?? id;
  }

  formatTime(utcIso: string): string {
    return formatTimeHHMM(Date.parse(utcIso), HOSPITAL_TIMEZONE);
  }

  formatTimeMs(ms: number): string {
    return formatTimeHHMM(ms, HOSPITAL_TIMEZONE);
  }

  formatShort(utcIso: string): string {
    return formatDateShort(Date.parse(utcIso), HOSPITAL_TIMEZONE);
  }

  formatShortDate(dateStr: string): string {
    return formatDateShort(
      hospitalLocalToUtcMs(dateStr, '12:00', HOSPITAL_TIMEZONE),
      HOSPITAL_TIMEZONE
    );
  }

  isSameHospitalDay(aIso: string, bIso: string): boolean {
    return (
      getHospitalDateString(Date.parse(aIso), HOSPITAL_TIMEZONE) ===
      getHospitalDateString(Date.parse(bIso), HOSPITAL_TIMEZONE)
    );
  }

  holdRemainingText(hold: Booking): string {
    if (!hold.expiresAtUtc) return '00:00';
    const remMs = Math.max(0, Date.parse(hold.expiresAtUtc) - this.state.nowMs());
    const sec = Math.floor(remMs / 1000);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  holdRemainingPct(hold: Booking): number {
    if (!hold.expiresAtUtc) return 0;
    const remMs = Math.max(0, Date.parse(hold.expiresAtUtc) - this.state.nowMs());
    return Math.min(100, Math.max(0, (remMs / HOLD_TTL_MS) * 100));
  }

  holdTurnoverEnd(hold: Booking): string {
    const endMs = Date.parse(hold.endUtc);
    const equip = this.state.resourceMap().get(hold.resources.equipmentId);
    const turnMs = equip ? getTurnoverMs(equip) : 45 * 60_000;
    return formatTimeHHMM(endMs + turnMs, HOSPITAL_TIMEZONE);
  }
}

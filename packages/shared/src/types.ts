export type Priority = 'EMERGENCY' | 'URGENT' | 'ELECTIVE';

export const PRIORITY_WEIGHT: Record<Priority, number> = {
  EMERGENCY: 3,
  URGENT: 2,
  ELECTIVE: 1,
};

export type ResourceType = 'THEATRE' | 'SURGEON' | 'ANAESTHETIST' | 'EQUIPMENT';

export type BookingStatus =
  | 'HOLD'
  | 'CONFIRMED'
  | 'CANCELLED'
  | 'NEEDS_MANUAL_ACTION'
  | 'EXPIRED';

export type AuditEventType =
  | 'CREATE'
  | 'HOLD'
  | 'CONFIRM'
  | 'BUMP'
  | 'RESCHEDULE'
  | 'CANCEL';

export interface Resource {
  id: string;
  name: string;
  subtitle?: string;
  type: ResourceType;
  turnoverMinutes: number;
}

export interface BookingResources {
  theatreId: string;
  surgeonId: string;
  anaesthetistId: string;
  equipmentId: string;
}

export interface Booking {
  id: string;
  procedure: string;
  priority: Priority;
  status: BookingStatus;
  startUtc: string; // ISO-8601 UTC
  endUtc: string; // ISO-8601 UTC (surgery end, before turnover)
  resources: BookingResources;
  holdId?: string;
  expiresAtUtc?: string;
  bumpedByBookingId?: string;
  manualActionReason?: string;
  createdAtUtc: string;
  updatedAtUtc: string;
}

export interface OccupiedSlot {
  id: string;
  procedure: string;
  priority: Priority;
  status: BookingStatus;
  startMs: number;
  endMs: number;
  resources: BookingResources;
  expiresAtMs?: number;
}

export interface ResourceCheckResult {
  resourceId: string;
  resourceName: string;
  resourceType: ResourceType;
  turnoverMinutes: number;
  ok: boolean;
  conflictBookingId?: string;
  conflictProcedure?: string;
  conflictEndsAtMs?: number;
  conflictTurnoverMinutes?: number;
  busyUntilMs?: number;
  freeFromMs: number;
  reason?: string;
}

export interface PlacementValidationResult {
  valid: boolean;
  startMs: number;
  endMs: number;
  checks: ResourceCheckResult[];
  nextValidStartMs: number | null;
  doubleHatWarning?: string;
}

export interface CascadeMove {
  bookingId: string;
  procedure: string;
  priority: Priority;
  depth: number;
  bumpedByBookingId: string;
  bumpedByProcedure: string;
  fromStartUtc: string;
  fromEndUtc: string;
  fromTheatreId: string;
  toStartUtc: string | null;
  toEndUtc: string | null;
  toTheatreId: string | null;
  needsManualAction: boolean;
  reason: string;
  children: CascadeMove[];
}

export interface CascadePlan {
  planId: string;
  dryRun: boolean;
  incomingBooking: {
    id: string;
    procedure: string;
    priority: Priority;
    startUtc: string;
    endUtc: string;
    resources: BookingResources;
  };
  moves: CascadeMove[];
  flatMoves: Omit<CascadeMove, 'children'>[];
  cascadeDepth: number;
  maxDepth: number;
  manualActionCount: number;
  ledgerSeq: number;
}

export interface AuditEvent {
  seq: number;
  type: AuditEventType;
  title: string;
  bookingId?: string;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
  createdAtUtc: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  totalEvents: number;
  verifiedCount: number;
  firstBrokenSeq: number | null;
  reason: string | null;
  storedHash?: string;
  recomputedHash?: string;
  checkpoint?: {
    headSeq: number;
    headHash: string;
    signatureValid: boolean;
    signedAtUtc: string;
  };
}

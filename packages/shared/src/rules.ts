import {
  Booking,
  BookingResources,
  OccupiedSlot,
  PlacementValidationResult,
  Resource,
  ResourceCheckResult,
  ResourceType,
} from './types';

export const CELL_MINUTES = 5;
export const CELL_MS = CELL_MINUTES * 60 * 1000;
export const HOLD_TTL_MS = 5 * 60 * 1000;
export const MAX_CASCADE_DEPTH = 5;
export const CASCADE_WINDOW_HOURS = 72;
export const CASCADE_WINDOW_MS = CASCADE_WINDOW_HOURS * 60 * 60 * 1000;
export const HOSPITAL_TIMEZONE = 'Europe/London';

export const DEFAULT_TURNOVER_MINUTES: Record<ResourceType, number> = {
  THEATRE: 30,
  SURGEON: 15,
  ANAESTHETIST: 15,
  EQUIPMENT: 45,
};

export interface CellClaim {
  resourceId: string;
  cell: number;
  kind: 'BOOKED' | 'TURNOVER';
}

export function toCellIndex(utcMs: number): number {
  return Math.floor(utcMs / CELL_MS);
}

export function fromCellIndex(cell: number): number {
  return cell * CELL_MS;
}

export function snapToCellStart(utcMs: number): number {
  return Math.round(utcMs / CELL_MS) * CELL_MS;
}

/**
 * Half-open interval overlap check: [startA, endA) vs [startB, endB).
 * Exact boundary touch (endA === startB or endB === startA) does NOT overlap.
 */
export function intervalsOverlap(
  startA: number,
  endA: number,
  startB: number,
  endB: number
): boolean {
  return startA < endB && startB < endA;
}

/**
 * Deduplicates resource IDs so a double-hatted person (same ID for surgeon and anaesthetist)
 * is never double-counted or self-conflicting.
 */
export function getUniqueResourceEntries(
  resources: BookingResources,
  resourceMap: Map<string, Resource>
): Array<{ resourceId: string; resource: Resource; roles: ResourceType[] }> {
  const ordered: Array<{ id: string; role: ResourceType }> = [
    { id: resources.theatreId, role: 'THEATRE' },
    { id: resources.surgeonId, role: 'SURGEON' },
    { id: resources.anaesthetistId, role: 'ANAESTHETIST' },
    { id: resources.equipmentId, role: 'EQUIPMENT' },
  ];

  const grouped = new Map<string, { resource: Resource; roles: ResourceType[] }>();
  for (const item of ordered) {
    if (!item.id) continue;
    const res = resourceMap.get(item.id);
    if (!res) continue;
    const existing = grouped.get(item.id);
    if (existing) {
      existing.roles.push(item.role);
    } else {
      grouped.set(item.id, { resource: res, roles: [item.role] });
    }
  }

  return Array.from(grouped.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([resourceId, val]) => ({
      resourceId,
      resource: val.resource,
      roles: val.roles,
    }));
}

export function getTurnoverMs(resource: Resource): number {
  const mins = resource.turnoverMinutes ?? DEFAULT_TURNOVER_MINUTES[resource.type] ?? 0;
  return mins * 60 * 1000;
}

/**
 * Computes all 5-minute time-grid cells required for a booking (surgery + turnover buffer).
 * Sorted deterministically by resourceId, then cell index.
 */
export function computeCellsForSlot(
  startMs: number,
  endMs: number,
  resources: BookingResources,
  resourceMap: Map<string, Resource>
): CellClaim[] {
  const entries = getUniqueResourceEntries(resources, resourceMap);
  const claims: CellClaim[] = [];

  const surgeryStartCell = toCellIndex(startMs);
  const surgeryEndCell = Math.ceil(endMs / CELL_MS);

  for (const entry of entries) {
    const turnoverMs = getTurnoverMs(entry.resource);
    const totalEndCell = Math.ceil((endMs + turnoverMs) / CELL_MS);

    for (let c = surgeryStartCell; c < surgeryEndCell; c++) {
      claims.push({ resourceId: entry.resourceId, cell: c, kind: 'BOOKED' });
    }
    for (let c = surgeryEndCell; c < totalEndCell; c++) {
      claims.push({ resourceId: entry.resourceId, cell: c, kind: 'TURNOVER' });
    }
  }

  return claims;
}

export function bookingToOccupiedSlot(b: Booking): OccupiedSlot {
  return {
    id: b.id,
    procedure: b.procedure,
    priority: b.priority,
    status: b.status,
    startMs: Date.parse(b.startUtc),
    endMs: Date.parse(b.endUtc),
    resources: b.resources,
    expiresAtMs: b.expiresAtUtc ? Date.parse(b.expiresAtUtc) : undefined,
  };
}

export function isSlotActive(slot: OccupiedSlot, nowMs: number): boolean {
  if (slot.status === 'CANCELLED' || slot.status === 'EXPIRED' || slot.status === 'NEEDS_MANUAL_ACTION') {
    return false;
  }
  if (slot.status === 'HOLD' && slot.expiresAtMs !== undefined && slot.expiresAtMs <= nowMs) {
    return false;
  }
  return true;
}

export function slotUsesResource(slot: OccupiedSlot, resourceId: string): boolean {
  const r = slot.resources;
  return (
    r.theatreId === resourceId ||
    r.surgeonId === resourceId ||
    r.anaesthetistId === resourceId ||
    r.equipmentId === resourceId
  );
}

/**
 * Validates whether a booking/move at [startMs, endMs) is conflict-free across all required resources.
 * Shared identically between Angular client-side drag/form validation and Express backend.
 */
export function validateBookingPlacement(params: {
  startMs: number;
  endMs: number;
  resources: BookingResources;
  resourceMap: Map<string, Resource>;
  existingSlots: OccupiedSlot[];
  excludeBookingId?: string;
  nowMs?: number;
  maxSearchHorizonMs?: number;
}): PlacementValidationResult {
  const {
    startMs,
    endMs,
    resources,
    resourceMap,
    existingSlots,
    excludeBookingId,
    nowMs = Date.now(),
    maxSearchHorizonMs = CASCADE_WINDOW_MS,
  } = params;

  const durationMs = endMs - startMs;
  const activeSlots = existingSlots.filter(
    (s) => s.id !== excludeBookingId && isSlotActive(s, nowMs)
  );

  const uniqueEntries = getUniqueResourceEntries(resources, resourceMap);
  const checks: ResourceCheckResult[] = [];

  let doubleHatWarning: string | undefined;
  if (resources.surgeonId && resources.surgeonId === resources.anaesthetistId) {
    const person = resourceMap.get(resources.surgeonId);
    const name = person?.name ?? resources.surgeonId;
    doubleHatWarning = `${name} is assigned as both surgeon and anaesthetist; deduplicated to a single resource claim.`;
  }

  for (const entry of uniqueEntries) {
    const res = entry.resource;
    const turnoverMin = res.turnoverMinutes ?? DEFAULT_TURNOVER_MINUTES[res.type] ?? 0;
    const turnoverMs = turnoverMin * 60 * 1000;
    const proposedEndWithTurnover = endMs + turnoverMs;

    const resourceSlots = activeSlots
      .filter((s) => slotUsesResource(s, res.id))
      .sort((a, b) => a.startMs - b.startMs);

    let conflictSlot: OccupiedSlot | undefined;
    for (const s of resourceSlots) {
      const sEndWithTurnover = s.endMs + turnoverMs;
      if (intervalsOverlap(startMs, proposedEndWithTurnover, s.startMs, sEndWithTurnover)) {
        conflictSlot = s;
        break;
      }
    }

    if (conflictSlot) {
      const busyUntilMs = conflictSlot.endMs + turnoverMs;
      const reason =
        startMs >= conflictSlot.endMs && startMs < busyUntilMs
          ? `Turnover from ${conflictSlot.procedure} until ${formatTimeHHMM(busyUntilMs)}`
          : `Busy with ${conflictSlot.procedure} (${formatTimeHHMM(conflictSlot.startMs)}–${formatTimeHHMM(busyUntilMs)})`;

      checks.push({
        resourceId: res.id,
        resourceName: res.name,
        resourceType: res.type,
        turnoverMinutes: turnoverMin,
        ok: false,
        conflictBookingId: conflictSlot.id,
        conflictProcedure: conflictSlot.procedure,
        conflictEndsAtMs: conflictSlot.endMs,
        conflictTurnoverMinutes: turnoverMin,
        busyUntilMs,
        freeFromMs: proposedEndWithTurnover,
        reason,
      });
    } else {
      checks.push({
        resourceId: res.id,
        resourceName: res.name,
        resourceType: res.type,
        turnoverMinutes: turnoverMin,
        ok: true,
        freeFromMs: proposedEndWithTurnover,
      });
    }
  }

  const valid = checks.every((c) => c.ok);
  const nextValidStartMs = valid
    ? startMs
    : findNextValidSlot({
        fromMs: startMs,
        durationMs,
        resources,
        resourceMap,
        existingSlots: activeSlots,
        excludeBookingId,
        nowMs,
        horizonMs: maxSearchHorizonMs,
      });

  return {
    valid,
    startMs,
    endMs,
    checks,
    nextValidStartMs,
    doubleHatWarning,
  };
}

/**
 * Finds the earliest 5-minute-aligned start time >= fromMs within horizonMs
 * where all required resources (including turnover) are simultaneously free.
 */
export function findNextValidSlot(params: {
  fromMs: number;
  durationMs: number;
  resources: BookingResources;
  resourceMap: Map<string, Resource>;
  existingSlots: OccupiedSlot[];
  excludeBookingId?: string;
  nowMs?: number;
  horizonMs?: number;
}): number | null {
  const {
    fromMs,
    durationMs,
    resources,
    resourceMap,
    existingSlots,
    excludeBookingId,
    nowMs = Date.now(),
    horizonMs = CASCADE_WINDOW_MS,
  } = params;

  const activeSlots = existingSlots.filter(
    (s) => s.id !== excludeBookingId && isSlotActive(s, nowMs)
  );
  const uniqueEntries = getUniqueResourceEntries(resources, resourceMap);
  const limitMs = fromMs + horizonMs;

  let candidate = Math.ceil(fromMs / CELL_MS) * CELL_MS;

  while (candidate <= limitMs) {
    let jumpTo: number | null = null;

    for (const entry of uniqueEntries) {
      const res = entry.resource;
      const turnoverMs = getTurnoverMs(res);
      const candidateEndWithTurnover = candidate + durationMs + turnoverMs;

      for (const s of activeSlots) {
        if (!slotUsesResource(s, res.id)) continue;
        const sEndWithTurnover = s.endMs + turnoverMs;
        if (intervalsOverlap(candidate, candidateEndWithTurnover, s.startMs, sEndWithTurnover)) {
          const nextAfter = Math.ceil(sEndWithTurnover / CELL_MS) * CELL_MS;
          if (jumpTo === null || nextAfter > jumpTo) {
            jumpTo = nextAfter;
          }
        }
      }
    }

    if (jumpTo === null) {
      return candidate;
    }
    candidate = Math.max(jumpTo, candidate + CELL_MS);
  }

  return null;
}

/**
 * Deterministic canonical JSON stringifier (sorted object keys recursively)
 * so SHA-256(prevHash + canonicalPayload) is identical across Node & browser.
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalStringify(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return (
    '{' +
    keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',') +
    '}'
  );
}

export function formatTimeHHMM(utcMs: number, timeZone: string = HOSPITAL_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(utcMs));
}

export function formatDateShort(utcMs: number, timeZone: string = HOSPITAL_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(new Date(utcMs));
}

export function formatDateLong(utcMs: number, timeZone: string = HOSPITAL_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(utcMs));
}

export function getTimeZoneAbbrev(utcMs: number, timeZone: string = HOSPITAL_TIMEZONE): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    timeZoneName: 'short',
  }).formatToParts(new Date(utcMs));
  return parts.find((p) => p.type === 'timeZoneName')?.value ?? 'UTC';
}

/**
 * Converts a local date (YYYY-MM-DD) + HH:MM in hospital timezone to UTC epoch ms,
 * handling DST transitions (e.g. Europe/London GMT <-> BST) accurately without external libs.
 */
export function hospitalLocalToUtcMs(
  dateStr: string,
  timeStr: string,
  timeZone: string = HOSPITAL_TIMEZONE
): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);

  // Initial guess in UTC
  const utcGuess = Date.UTC(y, m - 1, d, hh, mm, 0, 0);

  // Measure timezone offset at utcGuess
  const getOffsetMs = (ts: number): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ts));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    const hour = map.hour === 24 ? 0 : map.hour;
    const asUtc = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second);
    return asUtc - ts;
  };

  const offset1 = getOffsetMs(utcGuess);
  const candidate = utcGuess - offset1;
  const offset2 = getOffsetMs(candidate);
  return utcGuess - offset2;
}

export function getHospitalDateString(utcMs: number, timeZone: string = HOSPITAL_TIMEZONE): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(utcMs));
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

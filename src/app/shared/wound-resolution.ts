/**
 * One rule for "is this wound resolved?", the same as JADE-SHOP
 * (src/app/core/wound-resolution.util.ts) so the web chart, the PCP clinic and
 * WoundAPP agree.
 *
 * The wound record (patients/{id}/wounds/{woundId}) carries `clinicalStatus`,
 * written with every assessment save and by the explicit "Reopen" action.
 * Firestore rules refuse a new reevaluation while it is 'resolved'. Wounds
 * documented before that field existed fall back to the latest assessment's
 * progress status, unless the wound was reopened after that assessment.
 */
export type WoundClinicalStatus = 'active' | 'resolved';

export const RESOLVED_WOUND_MESSAGE =
  'This wound is resolved. Reopen it (recurrence or reopened wound) before documenting a new reevaluation.';

export function clinicalStatusForProgress(progressStatus: unknown): WoundClinicalStatus {
  return String(progressStatus ?? '').toLowerCase() === 'resolved' ? 'resolved' : 'active';
}

export interface WoundRecordLike {
  clinicalStatus?: string | null;
  reopenedAt?: unknown;
}

/** `progressStatus` is the latest assessment's progress status, any casing. */
export function isWoundResolved(
  latest: { progressStatus?: unknown; assessedAt?: unknown } | null | undefined,
  wound: WoundRecordLike | null | undefined,
): boolean {
  if (wound?.clinicalStatus === 'resolved') return true;
  if (clinicalStatusForProgress(latest?.progressStatus) !== 'resolved') return false;
  // Reopened after the resolving assessment: active again until the next assessment says otherwise.
  const reopened = millis(wound?.reopenedAt);
  return !(reopened > 0 && reopened >= millis(latest?.assessedAt));
}

/** For a wound's latest mobile assessment row (status is lowercased there). */
export function isLatestWoundResolved(
  latest: { status?: string | null; assessedAt?: Date | null } | null | undefined,
  woundId: string | null | undefined,
  records: Record<string, WoundRecordLike>,
): boolean {
  return isWoundResolved(latest ? { progressStatus: latest.status, assessedAt: latest.assessedAt } : null, woundId ? records[woundId] : null);
}

export function millis(value: any): number {
  if (!value) return 0;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (typeof value?.toDate === 'function') return value.toDate().getTime();
  if (typeof value?.seconds === 'number') return value.seconds * 1000;
  if (value instanceof Date) return value.getTime();
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

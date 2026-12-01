import { clinicalStatusForProgress, isWoundResolved } from './wound-resolution';

describe('wound resolution', () => {
  const day = (d: number) => new Date(2026, 10, d);

  it('maps the progress status to the wound clinical status, any casing', () => {
    expect(clinicalStatusForProgress('Resolved')).toBe('resolved');
    expect(clinicalStatusForProgress('resolved')).toBe('resolved');
    expect(clinicalStatusForProgress('Improving')).toBe('active');
    expect(clinicalStatusForProgress(null)).toBe('active');
  });

  it('trusts the wound record first', () => {
    expect(isWoundResolved({ progressStatus: 'improving', assessedAt: day(2) }, { clinicalStatus: 'resolved' })).toBeTrue();
  });

  it('falls back to the latest assessment for wounds without a status', () => {
    expect(isWoundResolved({ progressStatus: 'resolved', assessedAt: day(2) }, null)).toBeTrue();
    expect(isWoundResolved({ progressStatus: 'stable', assessedAt: day(2) }, null)).toBeFalse();
  });

  it('is active again once reopened after the resolving assessment', () => {
    expect(isWoundResolved({ progressStatus: 'Resolved', assessedAt: day(2) }, { clinicalStatus: 'active', reopenedAt: day(3) })).toBeFalse();
    expect(isWoundResolved({ progressStatus: 'Resolved', assessedAt: day(4) }, { reopenedAt: day(3) })).toBeTrue();
  });
});

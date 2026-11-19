import { semesterGpa, loadScale } from './grading.js';
import { getSetting } from './settings.js';

/**
 * 3.11.3 performance trends: group the approved results by academic period, sort the periods
 * chronologically, and keep the missing ones visible. The prototype could not do this - its
 * chart plotted a null GPA as a NaN coordinate, which drew a broken line instead of a gap.
 */
export function buildTrend(db, studentId, options = {}) {
  const scale = options.scale ?? loadScale(db);
  const roundDp = options.roundDp ?? getSetting(db, 'gpa.round_dp') ?? 2;
  const semesters = db.prepare('SELECT * FROM semesters ORDER BY sort_key').all();

  const points = semesters.map(semester => {
    const result = semesterGpa(db, studentId, semester, { scale, roundDp });
    return {
      semesterId: result.semesterId,
      label: result.label,
      sortKey: semester.sort_key,
      gpa: result.gpa,
      available: result.available,
      reason: result.reason,
      creditUnits: result.totalCreditUnits
    };
  });

  let lastValue = null;
  for (const point of points) {
    if (point.available) {
      point.changeFromPrevious = lastValue === null ? null : Math.round((point.gpa - lastValue) * 100) / 100;
      lastValue = point.gpa;
    } else {
      point.changeFromPrevious = null;
    }
  }

  const filled = points.filter(p => p.available);
  return {
    points,
    gaps: points.filter(p => !p.available).map(p => ({ semesterId: p.semesterId, label: p.label, reason: p.reason })),
    ordered: points.every((p, i, a) => i === 0 || a[i - 1].sortKey < p.sortKey),
    semestersWithData: filled.length,
    latest: filled.length ? filled.at(-1) : null,
    range: points.length ? `${points[0].label} to ${points.at(-1).label}` : null
  };
}

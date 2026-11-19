import { getSetting } from './settings.js';

/**
 * Grade-scale service. FR14 makes the grading rules configurable, so the mapping lives in
 * grade_scale_bands instead of the hardcoded gp()/grade() pair the prototype used.
 */

export function loadScale(db) {
  const bands = db.prepare(
    'SELECT band_id, grade_letter, grade_point, min_score, max_score, eligible FROM grade_scale_bands ORDER BY min_score DESC'
  ).all();
  return bands.map(b => ({ ...b, eligible: b.eligible === 1 }));
}

/** Returns the band a score falls in, or null when the scale does not cover it. */
export function classify(scale, score) {
  const value = Number(score);
  if (!Number.isFinite(value)) return null;
  const band = scale.find(b => value >= b.min_score && value <= b.max_score);
  return band ?? null;
}

export function scaleIsSane(scale, maxScore = 100) {
  const errors = [];
  if (scale.length === 0) errors.push('The grade scale has no bands, so no score can be converted to a grade point.');
  if (scale.length) {
    const sorted = [...scale].sort((a, b) => a.min_score - b.min_score);
    if (sorted[0].min_score > 0) errors.push(`Scores below ${sorted[0].min_score} have no band.`);
    if (sorted[sorted.length - 1].max_score < maxScore) errors.push(`Scores above ${sorted[sorted.length - 1].max_score} have no band.`);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].min_score <= sorted[i - 1].max_score) {
        errors.push(`Bands ${sorted[i - 1].grade_letter} and ${sorted[i].grade_letter} overlap.`);
      }
    }
  }
  return errors;
}

/**
 * 3.11.1 - approved grades and credit units for one student in one semester, converted with
 * the configured scale, weighted by units and divided by the total units.
 * 4.3.2 requires the empty cases to be handled, so an unavailable result names the reason
 * instead of returning a misleading 0.00.
 */
export function semesterGpa(db, studentId, semester, options = {}) {
  const scale = options.scale ?? loadScale(db);
  const roundDp = options.roundDp ?? getSetting(db, 'gpa.round_dp') ?? 2;
  const label = `${semester.academic_year} ${semester.semester_name}`;

  const courses = db.prepare(`
    SELECT e.enrollment_id, c.course_id, c.course_code, c.course_title, c.credit_units,
           g.grade_id, g.score, g.letter_grade, g.grade_point, g.status AS grade_status
    FROM enrollments e
    JOIN courses c ON c.course_id = e.course_id
    LEFT JOIN grades g ON g.enrollment_id = e.enrollment_id
    WHERE e.student_id = ? AND e.semester_id = ? AND e.status = 'active'
    ORDER BY c.course_code`).all(studentId, semester.semester_id);

  const lines = courses.map(course => {
    const approved = course.grade_status === 'approved';
    const band = approved ? classify(scale, course.score) : null;
    return {
      enrollmentId: course.enrollment_id,
      courseId: course.course_id,
      courseCode: course.course_code,
      courseTitle: course.course_title,
      creditUnits: course.credit_units,
      score: approved ? course.score : null,
      letterGrade: band ? band.grade_letter : null,
      gradePoint: band ? band.grade_point : null,
      counted: Boolean(band),
      excludedReason: !approved && course.grade_id == null ? 'no_grade'
        : (!approved ? 'grade_not_approved' : (band ? null : 'score_outside_scale'))
    };
  });

  const counted = lines.filter(l => l.counted);
  let weighted = 0;
  let units = 0;
  for (const line of counted) {
    weighted += line.gradePoint * line.creditUnits;
    units += line.creditUnits;
  }

  const available = units > 0;
  const gpa = available ? round(weighted / units, roundDp) : null;
  return {
    semesterId: semester.semester_id,
    label,
    academicYear: semester.academic_year,
    semesterName: semester.semester_name,
    available,
    reason: available ? null
      : (lines.length === 0 ? 'no_courses' : (counted.length === 0 ? 'no_approved_grades' : 'no_eligible_credit_units')),
    gpa,
    totalWeightedPoints: round(weighted, 4),
    totalCreditUnits: round(units, 2),
    courseCount: lines.length,
    gradedCount: counted.length,
    roundDp,
    lines
  };
}

/** CGPA = the same weighted average across every semester up to and including the period. */
export function cumulativeGpa(db, studentId, throughSemester, options = {}) {
  const scale = options.scale ?? loadScale(db);
  const roundDp = options.roundDp ?? getSetting(db, 'gpa.round_dp') ?? 2;
  const semesters = db.prepare(
    'SELECT * FROM semesters WHERE sort_key <= ? ORDER BY sort_key').all(throughSemester.sort_key);

  let weighted = 0, units = 0;
  const perSemester = [];
  for (const s of semesters) {
    const r = semesterGpa(db, studentId, s, { scale, roundDp });
    perSemester.push({ semesterId: s.semester_id, label: r.label, gpa: r.gpa, available: r.available });
    if (r.available) { weighted += r.totalWeightedPoints; units += r.totalCreditUnits; }
  }
  return {
    available: units > 0,
    cgpa: units > 0 ? round(weighted / units, roundDp) : null,
    totalCreditUnits: round(units, 2),
    throughLabel: `${throughSemester.academic_year} ${throughSemester.semester_name}`,
    perSemester
  };
}

export function round(value, dp) {
  if (!Number.isFinite(value)) return null;
  const f = 10 ** dp;
  return Math.round((value + Number.EPSILON * Math.abs(value)) * f) / f;
}

import { semesterLabel } from './records.js';
import { semesterGpa, loadScale, classify } from './grading.js';
import { semesterAttendance } from './attendance.js';
import { listForStudent } from './alerts.js';
import { getSetting } from './settings.js';
import { toCsv } from './csv.js';

/**
 * 4.3.6 reporting. Every export is built from the same services the dashboard uses, is
 * limited to the caller's authorised scope, and carries the period, the data source and the
 * generation date on its face.
 */

export function cohortRows(db, semester, studentIds, { scale = null, roundDp = null, policy = null } = {}) {
  const resolvedScale = scale ?? loadScale(db);
  const resolvedDp = roundDp ?? getSetting(db, 'gpa.round_dp') ?? 2;
  return studentIds.map(studentId => {
    const student = db.prepare('SELECT * FROM students WHERE student_id = ?').get(studentId);
    if (!student) return null;
    const gpa = semesterGpa(db, studentId, semester, { scale: resolvedScale, roundDp: resolvedDp });
    const attendance = semesterAttendance(db, studentId, semester.semester_id, { policy });
    const alerts = listForStudent(db, studentId, { status: 'active' });
    return {
      studentId: student.student_id,
      student_number: student.student_number,
      full_name: student.full_name,
      department: student.department,
      programme: student.programme,
      level: student.level,
      period: semesterLabel(semester),
      gpa: gpa.available ? gpa.gpa : '',
      gpa_status: gpa.available ? 'calculated' : (gpa.reason ?? 'unavailable'),
      credit_units: gpa.totalCreditUnits,
      attendance_percent: attendance.available ? attendance.percent : '',
      attendance_attended: attendance.attended,
      attendance_eligible: attendance.eligible,
      attendance_unrecorded: attendance.notRecorded,
      open_alerts: alerts.length,
      critical_alerts: alerts.filter(a => a.severity === 'critical').length
    };
  }).filter(Boolean);
}

const COHORT_COLUMNS = [
  { header: 'student_number', get: r => r.student_number },
  { header: 'full_name', get: r => r.full_name },
  { header: 'department', get: r => r.department },
  { header: 'programme', get: r => r.programme },
  { header: 'level', get: r => r.level },
  { header: 'period', get: r => r.period },
  { header: 'gpa', get: r => r.gpa },
  { header: 'gpa_status', get: r => r.gpa_status },
  { header: 'credit_units', get: r => r.credit_units },
  { header: 'attendance_percent', get: r => r.attendance_percent },
  { header: 'sessions_attended', get: r => r.attendance_attended },
  { header: 'sessions_eligible', get: r => r.attendance_eligible },
  { header: 'sessions_unrecorded', get: r => r.attendance_unrecorded },
  { header: 'open_alerts', get: r => r.open_alerts },
  { header: 'critical_alerts', get: r => r.critical_alerts }
];

/**
 * A comment-prefixed header block so a printed or shared CSV still states where the numbers
 * came from (4.3.6), followed by the data rows.
 */
export function cohortCsv(db, semester, studentIds, { generatedAt, requestedBy, source = 'Student Academic Analytics Dashboard' } = {}) {
  const rows = cohortRows(db, semester, studentIds);
  const body = toCsv(rows, COHORT_COLUMNS);
  const meta = [
    `# ${source}`,
    `# Period: ${semesterLabel(semester)}`,
    `# Generated: ${generatedAt}`,
    `# Requested by: ${requestedBy}`,
    `# Rows: ${rows.length}`,
    `# GPA is credit-weighted on the configured scale; attendance is sessions attended / eligible sessions (3.11.1, 3.11.2).`,
    ''
  ].join('\r\n');
  return meta + body;
}

const GRADE_COLUMNS = [
  { header: 'student_number', get: r => r.student_number },
  { header: 'full_name', get: r => r.full_name },
  { header: 'period', get: r => r.period },
  { header: 'course_code', get: r => r.course_code },
  { header: 'course_title', get: r => r.course_title },
  { header: 'credit_units', get: r => r.credit_units },
  { header: 'score', get: r => r.score },
  { header: 'letter_grade', get: r => r.letter_grade },
  { header: 'grade_point', get: r => r.grade_point },
  { header: 'grade_status', get: r => r.grade_status }
];

export function studentGradesCsv(db, student, semester, { generatedAt, requestedBy }) {
  const scale = loadScale(db);
  const rows = db.prepare(`
    SELECT s.student_number, s.full_name, c.course_code, c.course_title, c.credit_units,
           g.score, g.letter_grade, g.grade_point, g.status AS grade_status,
           sm.academic_year || ' ' || sm.semester_name AS period
    FROM enrollments e
    JOIN students s ON s.student_id = e.student_id
    JOIN courses c ON c.course_id = e.course_id
    JOIN semesters sm ON sm.semester_id = e.semester_id
    LEFT JOIN grades g ON g.enrollment_id = e.enrollment_id
    WHERE e.student_id = ? AND e.semester_id = ?
    ORDER BY c.course_code`).all(student.student_id, semester.semester_id)
    // FR14: the letter and the point value come from the scale as it is configured now, the
    // same way grading.js derives them for the screen, so editing the scale cannot leave the
    // export quoting the grade the record was saved under. A score that falls outside every
    // band exports its score and no grade.
    .map(row => {
      const band = row.grade_status === 'approved' ? classify(scale, row.score) : null;
      return {
        ...row,
        letter_grade: band ? band.grade_letter : null,
        grade_point: band ? band.grade_point : null
      };
    });
  const meta = [
    '# Student Academic Analytics Dashboard',
    `# Student: ${student.full_name} (${student.student_number})`,
    `# Period: ${semesterLabel(semester)}`,
    `# Generated: ${generatedAt}`,
    `# Requested by: ${requestedBy}`,
    '# Letter grades and grade points are derived from the grade scale in force at generation time.',
    ''
  ].join('\r\n');
  return meta + toCsv(rows, GRADE_COLUMNS);
}

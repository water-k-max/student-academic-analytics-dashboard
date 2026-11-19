import { getStudent, semesterLabel, getSemester, advisersFor, listSemesters } from './records.js';
import { semesterGpa, cumulativeGpa, loadScale } from './grading.js';
import { semesterAttendance } from './attendance.js';
import { buildTrend } from './trends.js';
import { listForStudent } from './alerts.js';
import { getSetting } from './settings.js';

/**
 * One assembly path for every dashboard (4.2: "all calculations (GPA/attendance) are
 * calculated using the same system"). The student console and the adviser console get the
 * same numbers because they call this.
 */
export function assemble(db, studentId, semester, options = {}) {
  if (!semester) {
    return { ok: false, error: 'No academic session is configured, so there is nothing to show yet.' };
  }
  const student = getStudent(db, studentId);
  if (!student) return { ok: false, error: 'Student not found.', status: 404 };

  const scale = options.scale ?? loadScale(db);
  const roundDp = options.roundDp ?? getSetting(db, 'gpa.round_dp') ?? 2;

  const gpaResult = semesterGpa(db, studentId, semester, { scale, roundDp });
  const cgpaResult = cumulativeGpa(db, studentId, semester, { scale, roundDp });
  const attendance = semesterAttendance(db, studentId, semester.semester_id, { policy: options.policy });
  const trend = buildTrend(db, studentId, { scale, roundDp });

  const attendanceByCourse = new Map(attendance.perCourse.map(c => [c.courseId, c]));
  const courses = gpaResult.lines.map(line => ({
    ...line,
    attendance: attendanceByCourse.get(line.courseId) ?? null
  }));

  return {
    ok: true,
    student: {
      studentId: student.student_id,
      studentNumber: student.student_number,
      fullName: student.full_name,
      department: student.department,
      programme: student.programme,
      level: student.level,
      status: student.status,
      advisers: advisersFor(db, student.student_id).map(a => ({ userId: a.user_id, fullName: a.full_name }))
    },
    period: {
      semesterId: semester.semester_id,
      label: semesterLabel(semester),
      academicYear: semester.academic_year,
      semesterName: semester.semester_name,
      status: semester.status
    },
    gpa: {
      available: gpaResult.available,
      value: gpaResult.gpa,
      reason: gpaResult.reason,
      totalCreditUnits: gpaResult.totalCreditUnits,
      totalWeightedPoints: gpaResult.totalWeightedPoints,
      gradedCourses: gpaResult.gradedCount,
      courses: gpaResult.courseCount,
      message: gpaResult.available ? null : gpaMessage(gpaResult.reason)
    },
    cgpa: {
      available: cgpaResult.available,
      value: cgpaResult.cgpa,
      reason: cgpaResult.available ? null : 'no_approved_grades',
      totalCreditUnits: cgpaResult.totalCreditUnits,
      through: cgpaResult.throughLabel,
      message: cgpaResult.available ? null: 'No approved grades yet, so a cumulative average is not available.'
    },
    attendance: {
      available: attendance.available,
      percent: attendance.percent,
      attended: attendance.attended,
      eligible: attendance.eligible,
      missed: attendance.missed,
      notRecorded: attendance.notRecorded,
      excluded: attendance.excluded,
      reason: attendance.reason,
      policy: attendance.policy,
      dateRange: attendance.dateRange,
      absences: attendance.absences,
      message: attendance.available ? null : 'No attendance data'
    },
    courses,
    trend,
    thresholds: {
      minGpa: thresholdFor(db, 'min_gpa'),
      minAttendance: thresholdFor(db, 'min_attendance'),
      gpaDrop: thresholdFor(db, 'gpa_drop'),
      scaleMax: Number(getSetting(db, 'gpa.scale_max') ?? 5)
    }
  };
}

function gpaMessage(reason) {
  return ({
    no_courses: 'No courses are registered for this semester.',
    no_approved_grades: 'No approved grades yet, so GPA is unavailable for this period.',
    no_eligible_credit_units: 'The grades on file carry no eligible credit units.'
  })[reason] ?? 'GPA is unavailable for this period.';
}

function thresholdFor(db, ruleType) {
  const row = db.prepare('SELECT threshold_value FROM alert_rules WHERE rule_type = ? AND active = 1 LIMIT 1').get(ruleType);
  return row ? row.threshold_value : null;
}

/** Semester list for the console's period filter, marked with which one is selected. */
export function periodOptions(db, selectedSemesterId) {
  return listSemesters(db).map(s => ({
    semesterId: s.semester_id,
    label: semesterLabel(s),
    status: s.status,
    selected: selectedSemesterId ? s.semester_id === selectedSemesterId : s.status === 'current'
  }));
}

export function resolveSemester(db, semesterId) {
  if (semesterId) {
    const s = getSemester(db, Number(semesterId));
    return { semester: s, error: s ? null : 'That academic session does not exist.' };
  }
  const rows = db.prepare("SELECT * FROM semesters WHERE status = 'current' ORDER BY sort_key DESC LIMIT 1").all();
  return { semester: rows[0] ?? db.prepare('SELECT * FROM semesters ORDER BY sort_key DESC LIMIT 1').get() ?? null, error: null };
}

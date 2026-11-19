import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../server/config.js';
import { seed } from '../server/seed.js';
import { semesterGpa, cumulativeGpa, classify, loadScale, scaleIsSane, round } from '../server/services/grading.js';
import { buildTrend } from '../server/services/trends.js';
import { semesterAttendance, percentFromCounts, attendancePolicy } from '../server/services/attendance.js';
import { conditionsFor, evaluate, listForStudent, setRule } from '../server/services/alerts.js';
import * as records from '../server/services/records.js';
import * as importer from '../server/services/import.js';
import { studentGradesCsv } from '../server/services/reports.js';
import { parseCsv, toCsv } from '../server/services/csv.js';

/**
 * Unit tier of the test plan in 4.5. Every case is named with the TC it answers so Chapter 4
 * can record the observed result against the right row. Each test gets its own in-memory
 * database: the calculation tests depend on the exact scores they set, and a shared database
 * would let one test's writes decide another's numbers.
 */

const ADMIN = { userId: 1, username: 'admin', role: 'administrator' };

function freshDb() {
  const db = openDatabase(':memory:');
  seed(db);
  return db;
}

function studentByNumber(db, number) {
  const row = db.prepare('SELECT student_id FROM students WHERE student_number = ?').get(number);
  assert.ok(row, `the demonstration data has no student ${number}`);
  return row.student_id;
}

function semesterBySortKey(db, sortKey) {
  return db.prepare('SELECT * FROM semesters WHERE sort_key = ?').get(sortKey);
}

/** A student invented for one test, plus the academic period new records land in. */
function makeStudent(db, number, name) {
  const created = records.createStudent(db, {
    studentNumber: number, fullName: name, department: 'Computer Science',
    programme: 'BSc Computer Science', level: 300
  }, ADMIN);
  assert.equal(created.ok, true, JSON.stringify(created.errors ?? created));
  return { studentId: created.studentId, semester: records.currentSemester(db) };
}

function addCourse(db, code, title, units) {
  const course = records.upsertCourse(db, { courseCode: code, courseTitle: title, creditUnits: units, department: 'Computer Science' }, ADMIN);
  assert.equal(course.ok, true, course.error);
  return course;
}

function enroll(db, studentId, course, semester) {
  return records.ensureEnrollment(db, studentId, course.courseId, semester.semester_id).enrollmentId;
}

function openSessions(db, course, semester, labels) {
  return labels.map(sessionLabel => {
    const r = records.createAttendanceSession(db, { courseId: course.courseId, semesterId: semester.semester_id, sessionLabel }, ADMIN);
    assert.equal(r.ok, true, r.error);
    return r.sessionId;
  });
}

const sessionLabels = n => Array.from({ length: n }, (_, i) => `Session ${i + 1}`);

const presentThenAbsent = (attended, total) =>
  Array.from({ length: total }, (_, i) => (i < attended ? 'present' : 'absent'));

function marks(db, sessions, studentId, statuses) {
  sessions.forEach((sessionId, i) => {
    const r = records.recordAttendance(db, { sessionId, studentId, status: statuses[i] }, ADMIN);
    assert.equal(r.ok, true, r.error);
  });
}

function body(csv) {
  return parseCsv(csv.split('\r\n').filter(l => !l.startsWith('#')).join('\r\n')).rows;
}

function counts(a) {
  return { attended: a.attended, missed: a.missed, eligible: a.eligible, excluded: a.excluded, percent: a.percent };
}

// --------------------------------------------------------------------------- TC04

describe('TC04 GPA calculation', () => {
  test('the seeded semester GPA equals the same arithmetic done by hand', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const semester = semesterBySortKey(db, 4);

    const rows = db.prepare(`
      SELECT c.credit_units, g.grade_point FROM grades g
      JOIN enrollments e ON e.enrollment_id = g.enrollment_id
      JOIN courses c ON c.course_id = e.course_id
      WHERE e.student_id = ? AND e.semester_id = ? AND g.status = 'approved'`).all(studentId, semester.semester_id);

    const weighted = rows.reduce((sum, r) => sum + r.grade_point * r.credit_units, 0);
    const units = rows.reduce((sum, r) => sum + r.credit_units, 0);

    const gpa = semesterGpa(db, studentId, semester);
    assert.equal(rows.length, 5, 'the demonstration period has five courses');
    assert.equal(units, 14, 'and fourteen credit units');
    assert.equal(weighted, 30, 'the seeded scores give thirty weighted points');
    assert.equal(gpa.totalCreditUnits, units);
    assert.equal(gpa.totalWeightedPoints, weighted);
    assert.equal(gpa.gradedCount, rows.length);
    assert.equal(gpa.gpa, round(weighted / units, 2));
    assert.equal(gpa.gpa, 2.14);
  });

  test('a grade is classified from the configured scale and weighted by credit units', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const semester = semesterBySortKey(db, 1);

    // Three courses on known scale values and the rest of the period withdrawn, so the expected
    // answer is (5*3 + 4*3 + 3*3) / 9 rather than whatever the seed happened to hold.
    for (const [code, score] of [['CSC101', 75], ['PHY101', 65], ['STA101', 55]]) {
      const r = records.setGrade(db, { studentNumber: 'CSC/21/0412', courseCode: code, semesterId: semester.semester_id, score, status: 'approved' }, ADMIN);
      assert.equal(r.ok, true, r.error);
      assert.equal(r.band.grade_letter, { CSC101: 'A', PHY101: 'B', STA101: 'C' }[code], `${code} at ${score} classifies on the configured scale`);
    }
    for (const code of ['MTH101', 'GST101']) {
      const r = records.setGrade(db, { studentNumber: 'CSC/21/0412', courseCode: code, semesterId: semester.semester_id, score: 60, status: 'rescinded' }, ADMIN);
      assert.equal(r.ok, true, r.error);
    }

    const gpa = semesterGpa(db, studentId, semester);
    assert.equal(gpa.totalCreditUnits, 9, 'only the three approved courses carry units');
    assert.equal(gpa.totalWeightedPoints, 36);
    assert.equal(gpa.gpa, 4);
    assert.deepEqual(gpa.lines.filter(l => !l.counted).map(l => l.courseCode).sort(), ['GST101', 'MTH101']);
    assert.deepEqual(gpa.lines.filter(l => l.excludedReason === 'grade_not_approved').map(l => l.courseCode).sort(), ['GST101', 'MTH101'],
      'a rescinded grade is excluded and the reason names it');
  });

  test('rounding is applied to the final GPA, not to each course', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const semester = semesterBySortKey(db, 4);
    assert.equal(semesterGpa(db, studentId, semester, { roundDp: 3 }).gpa, 2.143);
    assert.equal(semesterGpa(db, studentId, semester, { roundDp: 1 }).gpa, 2.1);
    assert.equal(semesterGpa(db, studentId, semester).gpa, 2.14, 'the setting default is two places');
    assert.equal(semesterGpa(db, studentId, semester).lines.filter(l => l.gradePoint === 1).length, 1,
      'the course worth one point keeps it instead of being rounded away');
  });

  test('CGPA sums weighted points and units over every period up to the one asked for', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const through = semesterBySortKey(db, 4);
    const cgpa = cumulativeGpa(db, studentId, through);

    let weighted = 0;
    let units = 0;
    for (const s of records.listSemesters(db)) {
      const g = semesterGpa(db, studentId, s);
      weighted += g.totalWeightedPoints;
      units += g.totalCreditUnits;
    }
    assert.equal(cgpa.available, true);
    assert.equal(cgpa.totalCreditUnits, units);
    assert.equal(units, 56, 'four periods of fourteen units');
    assert.equal(cgpa.cgpa, round(weighted / units, 2));
    assert.equal(cgpa.cgpa, 3.66);
    assert.equal(cgpa.perSemester.length, 4);
    assert.equal(cgpa.throughLabel, '2024/25 Second');
  });

  test('CGPA is not the mean of the semester GPAs when the periods carry different units', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const first = semesterBySortKey(db, 1);
    const through = semesterBySortKey(db, 4);

    // Withdraw the two-unit course from the first period only, so that period carries 12 units.
    const r = records.setGrade(db, { studentNumber: 'CSC/21/0412', courseCode: 'GST101', semesterId: first.semester_id, score: 81, status: 'rescinded' }, ADMIN);
    assert.equal(r.ok, true, r.error);

    const perSemester = records.listSemesters(db).map(s => semesterGpa(db, studentId, s));
    assert.deepEqual(perSemester.map(g => g.totalCreditUnits), [12, 14, 14, 14]);
    assert.deepEqual(perSemester.map(g => g.gpa), [4.5, 4.57, 3.36, 2.14]);

    const cgpa = cumulativeGpa(db, studentId, through);
    assert.equal(cgpa.totalCreditUnits, 54);
    assert.equal(cgpa.cgpa, 3.61, 'the shorter period carries less weight');
    assert.notEqual(cgpa.cgpa, round(perSemester.reduce((s, g) => s + g.gpa, 0) / 4, 2),
      'the mean of the four GPAs is 3.64, which is the answer 3.11.1 rejects');
  });
});

// --------------------------------------------------------------------------- TC05

describe('TC05 no eligible grades', () => {
  test('a period with no courses says why instead of reporting 0.00', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const created = records.createSemester(db, { academicYear: '2030/31', semesterName: 'First', dateStarted: '2030-09-01', dateEnded: '2031-01-31' }, ADMIN);
    assert.equal(created.ok, true, created.error);
    const empty = records.getSemester(db, created.semesterId);

    const gpa = semesterGpa(db, studentId, empty);
    assert.equal(gpa.courseCount, 0);
    assert.equal(gpa.available, false);
    assert.equal(gpa.gpa, null);
    assert.equal(gpa.reason, 'no_courses');
    assert.equal(Number.isFinite(gpa.gpa), false, 'never a number, so the console cannot plot one');
  });

  test('enrolments with no approved grade are reported as no_approved_grades', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9002', 'Ungraded Student');
    const course = addCourse(db, 'PHI900', 'Ungraded Course', 3);
    enroll(db, made.studentId, course, made.semester);

    const gpa = semesterGpa(db, made.studentId, made.semester);
    assert.equal(gpa.available, false);
    assert.equal(gpa.gpa, null);
    assert.equal(gpa.reason, 'no_approved_grades');
    assert.equal(gpa.courseCount, 1);
    assert.equal(gpa.gradedCount, 0);
    assert.equal(gpa.lines[0].excludedReason, 'no_grade');
  });

  test('a draft grade is not counted', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9003', 'Draft Student');
    const course = addCourse(db, 'PHI901', 'Draft Course', 3);
    const enrollmentId = enroll(db, made.studentId, course, made.semester);

    const r = records.setGrade(db, { enrollmentId, score: 72, status: 'draft' }, ADMIN);
    assert.equal(r.ok, true, r.error);
    const gpa = semesterGpa(db, made.studentId, made.semester);
    assert.equal(gpa.available, false);
    assert.equal(gpa.reason, 'no_approved_grades');
    assert.equal(gpa.lines[0].excludedReason, 'grade_not_approved');
    assert.equal(gpa.lines[0].score, null, 'a draft score is not published as a result');
  });

  test('an approved score the scale cannot classify is named, not silently zeroed', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9004', 'Outside Scale');
    const course = addCourse(db, 'PHI902', 'Outside Scale Course', 3);
    const enrollmentId = enroll(db, made.studentId, course, made.semester);

    records.setGrade(db, { enrollmentId, score: 72, status: 'approved' }, ADMIN);
    assert.equal(semesterGpa(db, made.studentId, made.semester).gpa, 5);

    // FR14: the institution shortens the scale so that nothing covers 70 to 100. The stored
    // result is now meaningless, and 0.00 would be a lie - it would read as a fail.
    db.prepare('DELETE FROM grade_scale_bands WHERE grade_letter IN (?, ?)').run('A', 'B');
    const gpa = semesterGpa(db, made.studentId, made.semester);
    assert.equal(loadScale(db).length, 4);
    assert.equal(gpa.available, false);
    assert.equal(gpa.gradedCount, 0);
    assert.equal(gpa.reason, 'no_approved_grades');
    assert.equal(gpa.lines[0].counted, false);
    assert.equal(gpa.lines[0].excludedReason, 'score_outside_scale');
    assert.equal(gpa.lines[0].gradePoint, null);
  });
});

// --------------------------------------------------------------------------- TC06

describe('TC06 attendance calculation', () => {
  test('eight attended of ten eligible is 80%', () => {
    assert.equal(percentFromCounts(8, 10), 80);

    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9005', 'Attendance Student');
    const course = addCourse(db, 'GEO900', 'Ten Sessions', 2);
    enroll(db, made.studentId, course, made.semester);
    const sessions = openSessions(db, course, made.semester, sessionLabels(10));
    marks(db, sessions, made.studentId, presentThenAbsent(8, 10));

    const attendance = semesterAttendance(db, made.studentId, made.semester.semester_id, { courseId: course.courseId });
    assert.equal(attendance.available, true);
    assert.equal(attendance.attended, 8);
    assert.equal(attendance.missed, 2);
    assert.equal(attendance.eligible, 10);
    assert.equal(attendance.percent, 80);
    assert.deepEqual(attendance.perCourse.map(c => [c.courseCode, c.percent]), [['GEO900', 80]]);
  });

  test('unmarked sessions stay in the denominator and are listed separately', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9006', 'Partly Marked');
    const course = addCourse(db, 'GEO901', 'Partly Marked Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const sessions = openSessions(db, course, made.semester, ['S1', 'S2', 'S3', 'S4']);
    marks(db, sessions.slice(0, 2), made.studentId, ['present', 'present']);

    const attendance = semesterAttendance(db, made.studentId, made.semester.semester_id, { courseId: course.courseId });
    assert.deepEqual({ attended: attendance.attended, eligible: attendance.eligible, notRecorded: attendance.notRecorded },
      { attended: 2, eligible: 4, notRecorded: 2 });
    assert.equal(attendance.percent, 50, 'the denominator is the sessions in the period, not the sessions marked');
    assert.equal(attendance.policy.unmarkedCountsAsMissed, true, 'and the policy is reported with the number');
  });

  test('excused absences follow the configurable setting', () => {
    const db = freshDb();
    assert.equal(attendancePolicy(db).excusedCountsAs, 'excluded', 'the shipped default');

    const made = makeStudent(db, 'CSC/25/9007', 'Policy Student');
    const course = addCourse(db, 'GEO902', 'Policy Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const sessions = openSessions(db, course, made.semester, ['P1', 'P2', 'P3', 'P4']);
    marks(db, sessions, made.studentId, ['present', 'present', 'absent', 'excused']);

    const read = mode => semesterAttendance(db, made.studentId, made.semester.semester_id, {
      courseId: course.courseId,
      policy: { excusedCountsAs: mode, cancelledSessionsExcluded: true, unmarkedCountsAsMissed: true }
    });

    assert.deepEqual(counts(read('excluded')), { attended: 2, missed: 1, eligible: 3, excluded: 1, percent: 66.7 });
    assert.deepEqual(counts(read('present')), { attended: 3, missed: 1, eligible: 4, excluded: 0, percent: 75 });
    assert.deepEqual(counts(read('absent')), { attended: 2, missed: 2, eligible: 4, excluded: 0, percent: 50 });
  });

  test('a cancelled session leaves the denominator entirely', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9008', 'Cancelled Course');
    const course = addCourse(db, 'GEO903', 'Cancelled Sessions Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const sessions = openSessions(db, course, made.semester, ['C1', 'C2', 'C3']);
    marks(db, sessions.slice(0, 2), made.studentId, ['present', 'absent']);
    db.prepare("UPDATE attendance_sessions SET status = 'cancelled' WHERE session_id = ?").run(sessions[2]);

    assert.deepEqual(counts(semesterAttendance(db, made.studentId, made.semester.semester_id, { courseId: course.courseId })),
      { attended: 1, missed: 1, eligible: 2, excluded: 1, percent: 50 },
      'the cancelled session is neither attended nor missed');
  });

  test('the percentage is reported to one decimal and never invented', () => {
    assert.equal(percentFromCounts(2, 3), 66.7);
    assert.equal(percentFromCounts(1, 3), 33.3);
    assert.equal(percentFromCounts(0, 0), null);
    assert.equal(percentFromCounts(5, -1), null);
    assert.equal(percentFromCounts('8', 10), null, 'only numbers are accepted');
  });
});

// --------------------------------------------------------------------------- TC07

describe('TC07 no attendance sessions', () => {
  test('a period with no scheduled session returns no data and no division', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9009', 'No Sessions');
    const course = addCourse(db, 'GEO904', 'No Sessions Course', 2);
    enroll(db, made.studentId, course, made.semester);

    const attendance = semesterAttendance(db, made.studentId, made.semester.semester_id, { courseId: course.courseId });
    assert.equal(attendance.available, false);
    assert.equal(attendance.reason, 'no_sessions');
    assert.equal(attendance.eligible, 0);
    assert.equal(attendance.percent, null);
    assert.equal(Number.isFinite(attendance.percent), false, 'never NaN and never 0%');
  });

  test('a period whose only sessions are cancelled has no eligible sessions', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9010', 'All Cancelled');
    const course = addCourse(db, 'GEO905', 'Cancelled Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const [sessionId] = openSessions(db, course, made.semester, ['K1']);
    db.prepare("UPDATE attendance_sessions SET status = 'cancelled' WHERE session_id = ?").run(sessionId);

    const attendance = semesterAttendance(db, made.studentId, made.semester.semester_id, { courseId: course.courseId });
    assert.equal(attendance.available, false);
    assert.equal(attendance.reason, 'no_eligible_sessions');
    assert.equal(attendance.excluded, 1);
    assert.equal(attendance.percent, null);
  });

  test('a student with no enrolment has no attendance, which is not zero per cent', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9011', 'Not Enrolled Any Course');
    const attendance = semesterAttendance(db, made.studentId, made.semester.semester_id);
    assert.equal(attendance.available, false);
    assert.equal(attendance.percent, null);
    assert.equal(attendance.reason, 'no_sessions');
    assert.deepEqual(attendance.perCourse, []);
  });
});

// --------------------------------------------------------------------------- TC08

describe('TC08 performance trend', () => {
  test('points come back in chronological order with the change from the previous period', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const trend = buildTrend(db, studentId);

    assert.equal(trend.ordered, true);
    assert.deepEqual(trend.points.map(p => p.sortKey), [1, 2, 3, 4]);
    assert.deepEqual(trend.points.map(p => p.label), ['2023/24 First', '2023/24 Second', '2024/25 First', '2024/25 Second']);
    assert.deepEqual(trend.points.map(p => p.gpa), [4.57, 4.57, 3.36, 2.14]);
    assert.deepEqual(trend.points.map(p => p.changeFromPrevious), [null, 0, -1.21, -1.22],
      'the first period has nothing to compare with');
    assert.deepEqual(trend.points.map(p => p.creditUnits), [14, 14, 14, 14]);
    assert.equal(trend.semestersWithData, 4);
    assert.deepEqual(trend.gaps, []);
    assert.equal(trend.latest.label, '2024/25 Second');
    assert.equal(trend.range, '2023/24 First to 2024/25 Second');
  });

  test('a period without grades is kept visible as a gap, not plotted as a number', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const second = semesterBySortKey(db, 2);
    db.prepare(`DELETE FROM grades WHERE enrollment_id IN (
      SELECT enrollment_id FROM enrollments WHERE student_id = ? AND semester_id = ?)`)
      .run(studentId, second.semester_id);

    const trend = buildTrend(db, studentId);
    assert.equal(trend.points[1].available, false);
    assert.equal(trend.points[1].gpa, null);
    assert.equal(trend.points[1].changeFromPrevious, null, 'a gap cannot be a change');
    assert.deepEqual(trend.gaps.map(g => g.label), ['2023/24 Second']);
    assert.deepEqual(trend.points.map(p => p.gpa), [4.57, null, 3.36, 2.14]);
    assert.equal(trend.semestersWithData, 3);
    assert.equal(trend.points[2].changeFromPrevious, -1.21,
      'the next change is measured from the last period that had data, not from the gap');
    assert.equal(trend.ordered, true, 'a gap does not break the ordering');
  });

  test('a student with no records at all produces no coordinates', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9012', 'No Results');
    const trend = buildTrend(db, made.studentId);
    assert.equal(trend.points.length, 4, 'every academic period is still represented');
    assert.deepEqual(trend.points.map(p => p.gpa), [null, null, null, null]);
    assert.deepEqual(trend.points.map(p => p.reason), ['no_courses', 'no_courses', 'no_courses', 'no_courses']);
    assert.equal(trend.latest, null);
    assert.equal(trend.gaps.length, 4);
    assert.equal(trend.range, '2023/24 First to 2024/25 Second');
  });
});

// --------------------------------------------------------------------------- TC09

describe('TC09 low attendance and low GPA alerts', () => {
  test('a student below the attendance threshold raises one alert stating value, threshold and period', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9013', 'Low Attendance');
    const course = addCourse(db, 'GEO906', 'Attendance Alert Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const sessions = openSessions(db, course, made.semester, sessionLabels(10));
    marks(db, sessions, made.studentId, presentThenAbsent(7, 10));

    const rule = db.prepare("SELECT * FROM alert_rules WHERE rule_type = 'min_attendance'").get();
    setRule(db, rule.rule_id, { thresholdValue: 75, active: true });

    const { found } = conditionsFor(db, made.studentId, made.semester);
    assert.equal(found.length, 1, 'only the attendance rule is breached');
    assert.equal(found[0].metricValue, 70);
    assert.equal(found[0].threshold, 75);
    assert.equal(found[0].courseId, course.courseId, 'the alert is scoped to the course that measured it');
    assert.match(found[0].message, /GEO906 Attendance Alert Course: 7 of 10 eligible sessions attended \(70% against the 75% threshold\) in 2024\/25 Second/);
    assert.ok(found[0].suggestedStep, 'the alert carries a next step');

    const run = evaluate(db, made.studentId, made.semester);
    assert.equal(run.created.length, 1);
    const stored = db.prepare('SELECT * FROM alerts WHERE alert_id = ?').get(run.created[0].alertId);
    assert.equal(stored.metric_value, 70);
    assert.equal(stored.threshold_snapshot, 75);
    assert.equal(stored.course_id, course.courseId);
    assert.equal(stored.period, '2024/25 Second');
    assert.equal(stored.status, 'active');
    assert.equal(stored.severity, 'watch');
    assert.match(stored.message, /Suggested next step/);
  });

  test('a GPA below the support threshold raises a critical alert', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9014', 'Low Gpa');
    const course = addCourse(db, 'GEO907', 'Failing Course', 3);
    const enrollmentId = enroll(db, made.studentId, course, made.semester);
    records.setGrade(db, { enrollmentId, score: 35, status: 'approved' }, ADMIN);

    const run = evaluate(db, made.studentId, made.semester);
    const gpaAlert = run.created.find(c => c.severity === 'critical');
    assert.ok(gpaAlert, 'a GPA of 0.00 is below the 2.00 threshold');
    assert.equal(gpaAlert.metricValue, 0);
    assert.equal(gpaAlert.threshold, 2);
    assert.match(gpaAlert.message, /GPA 0\.00 is below the 2\.00 threshold for 2024\/25 Second/);
    assert.equal(run.created.length, 1, 'no attendance sessions exist, so no attendance alert is invented');
  });

  test('a student who meets every rule raises nothing', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9015', 'No Breach');
    const course = addCourse(db, 'GEO908', 'Passing Course', 3);
    const enrollmentId = enroll(db, made.studentId, course, made.semester);
    records.setGrade(db, { enrollmentId, score: 72, status: 'approved' }, ADMIN);
    const sessions = openSessions(db, course, made.semester, sessionLabels(4));
    marks(db, sessions, made.studentId, presentThenAbsent(4, 4));

    assert.deepEqual(conditionsFor(db, made.studentId, made.semester).found, []);
    assert.deepEqual(evaluate(db, made.studentId, made.semester).created, []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE student_id = ?').get(made.studentId).n, 0);
  });
});

// --------------------------------------------------------------------------- TC10

describe('TC10 threshold boundary', () => {
  test('a minimum rule fires strictly below the threshold, so a student on it does not alert', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9016', 'Exactly At Threshold');
    const course = addCourse(db, 'GEO909', 'Boundary Course', 3);
    const enrollmentId = enroll(db, made.studentId, course, made.semester);

    // GPA exactly 2.00 (a D on one 3-unit course) and attendance exactly 75% (3 of 4).
    records.setGrade(db, { enrollmentId, score: 45, status: 'approved' }, ADMIN);
    const sessions = openSessions(db, course, made.semester, ['B1', 'B2', 'B3', 'B4']);
    marks(db, sessions, made.studentId, presentThenAbsent(3, 4));

    assert.equal(semesterGpa(db, made.studentId, made.semester).gpa, 2);
    assert.equal(semesterAttendance(db, made.studentId, made.semester.semester_id, { courseId: course.courseId }).percent, 75);
    assert.deepEqual(conditionsFor(db, made.studentId, made.semester).found.map(c => c.ruleId), [],
      'both minimum rules are exactly met, so neither fires');

    // One step lower on each measure and the same two rules do fire.
    const corrected = records.recordAttendance(db, { sessionId: sessions[2], studentId: made.studentId, status: 'absent', correctionReason: 'Boundary test step down' }, ADMIN);
    assert.equal(corrected.ok, true, corrected.error);
    const r = records.setGrade(db, { enrollmentId, score: 44, status: 'approved' }, ADMIN);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.band.grade_letter, 'E', '44 falls in the band below 45');

    const fired = conditionsFor(db, made.studentId, made.semester).found;
    assert.deepEqual(fired.map(c => [c.metricValue, c.threshold]).sort(), [[1, 2], [50, 75]],
      'attendance 50% against 75% and GPA 1.00 against 2.00');
  });

  test('a drop rule fires at exactly its threshold, unlike the minimum rules', () => {
    const db = freshDb();
    const studentId = makeStudent(db, 'CSC/25/9017', 'Drop Student').studentId;
    const semesters = records.listSemesters(db);
    const previous = semesters[2];
    const current = semesters[3];

    const before = addCourse(db, 'DRP101', 'Before', 3);
    const after = addCourse(db, 'DRP102', 'After', 3);
    records.setGrade(db, { enrollmentId: enroll(db, studentId, before, previous), score: 55, status: 'approved' }, ADMIN); // C = 3.00
    records.setGrade(db, { enrollmentId: enroll(db, studentId, after, current), score: 47, status: 'approved' }, ADMIN);   // D = 2.00

    const dropRule = db.prepare("SELECT * FROM alert_rules WHERE rule_type = 'gpa_drop'").get();
    assert.equal(semesterGpa(db, studentId, previous).gpa, 3);
    assert.equal(semesterGpa(db, studentId, current).gpa, 2);

    setRule(db, dropRule.rule_id, { thresholdValue: 2, active: true });
    assert.deepEqual(conditionsFor(db, studentId, current).found.filter(c => c.ruleId === dropRule.rule_id), [],
      'a drop of 1.00 is below a threshold of 2.00');

    setRule(db, dropRule.rule_id, { thresholdValue: 1, active: true });
    const fired = conditionsFor(db, studentId, current).found.filter(c => c.ruleId === dropRule.rule_id);
    assert.equal(fired.length, 1, 'a drop of exactly the threshold fires (>=, not >)');
    assert.match(fired[0].message, /a drop of 1\.00 against the 1\.00 threshold/);
    assert.equal(fired[0].severity, 'watch');
  });

  test('a threshold outside the measure it governs is refused', () => {
    const db = freshDb();
    const gpaRule = db.prepare("SELECT * FROM alert_rules WHERE rule_type = 'min_gpa'").get();
    const attendanceRule = db.prepare("SELECT * FROM alert_rules WHERE rule_type = 'min_attendance'").get();

    const tooHigh = setRule(db, gpaRule.rule_id, { thresholdValue: 9, active: true });
    assert.equal(tooHigh.ok, false);
    assert.match(tooHigh.error, /cannot exceed the scale maximum/);
    assert.match(setRule(db, attendanceRule.rule_id, { thresholdValue: 101, active: true }).error, /cannot exceed 100/);
    assert.equal(setRule(db, attendanceRule.rule_id, { thresholdValue: -5, active: true }).error, 'Threshold must be a number of 0 or more.');
    assert.equal(setRule(db, 4242, { thresholdValue: 1, active: true }).error, 'Rule not found.');
    assert.deepEqual(db.prepare('SELECT rule_type, threshold_value FROM alert_rules ORDER BY rule_id').all()
      .map(r => [r.rule_type, r.threshold_value]), [
      ['min_gpa', 2],
      ['min_attendance', 75],
      ['gpa_drop', 0.5]
    ], 'every refused change left the stored rule alone');
  });
});

// --------------------------------------------------------------------------- TC11

describe('TC11 duplicate alert', () => {
  test('re-running the check for the same condition and period raises nothing twice', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const semester = semesterBySortKey(db, 3);

    const first = evaluate(db, studentId, semester);
    assert.equal(first.created.length, 1, 'the demonstration student declines in this period');
    const second = evaluate(db, studentId, semester);
    assert.equal(second.created.length, 0, 'the second run adds nothing');
    assert.equal(second.existing.length, 1);
    assert.equal(second.existing[0].alertId, first.created[0].alertId, 'and reports the alert already open');

    const rows = db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE student_id = ? AND period = ?').get(studentId, '2024/25 First').n;
    assert.equal(rows, 1, 'one row, not two');
  });

  test('the database itself refuses a second active alert for the same student, rule, period and course', () => {
    const db = freshDb();
    const template = db.prepare("SELECT * FROM alerts WHERE course_id IS NOT NULL AND status = 'active' LIMIT 1").get();
    assert.ok(template, 'the demonstration data leaves at least one course-scoped alert');
    const insert = db.prepare(`INSERT INTO alerts
      (student_id, rule_id, course_id, period, metric_value, threshold_snapshot, message, severity, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`);
    assert.throws(() => insert.run(template.student_id, template.rule_id, template.course_id, template.period,
      10, 75, 'deliberate duplicate', 'watch', new Date().toISOString()), /UNIQUE|constraint/,
      'the partial unique index is the guard, not the calling code');

    // A closed alert does not block a fresh one for the same condition.
    db.prepare('UPDATE alerts SET status = ? WHERE alert_id = ?').run('dismissed', template.alert_id);
    assert.doesNotThrow(() => insert.run(template.student_id, template.rule_id, template.course_id, template.period,
      10, 75, 'reopened condition', 'watch', new Date().toISOString()));
  });

  test('an alert states honestly whether the condition still holds after the threshold moves', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9018', 'Stale Alert');
    const course = addCourse(db, 'GEO910', 'Stale Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const sessions = openSessions(db, course, made.semester, ['T1', 'T2', 'T3', 'T4']);
    marks(db, sessions, made.studentId, presentThenAbsent(3, 4));

    const rule = db.prepare("SELECT * FROM alert_rules WHERE rule_type = 'min_attendance'").get();
    setRule(db, rule.rule_id, { thresholdValue: 85, active: true });
    const run = evaluate(db, made.studentId, made.semester);
    assert.equal(run.created.length, 1, '75% is below the 85% threshold at the time of the check');

    setRule(db, rule.rule_id, { thresholdValue: 75, active: true });
    const alerts = listForStudent(db, made.studentId, { status: 'active' });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].thresholdRaisedAs, 85, 'the snapshot the alert was raised under is kept');
    assert.equal(alerts[0].thresholdNow, 75);
    assert.equal(alerts[0].thresholdChanged, true);
    assert.equal(alerts[0].conditionStillMet, false, 'and the record says the current threshold is not breached');
    assert.equal(alerts[0].status, 'active', 'nothing auto-resolved it; a person closes alerts');
  });
});

// ------------------------------------------------------------------ TC12, TC13, TC16

describe('TC12 invalid grade input', () => {
  test('a score outside 0 to 100 is rejected with a clear message and writes nothing', () => {
    const db = freshDb();
    const enrollmentId = db.prepare('SELECT enrollment_id FROM enrollments LIMIT 1').get().enrollment_id;
    const gradeCount = () => db.prepare('SELECT COUNT(*) AS n FROM grades').get().n;
    const before = gradeCount();

    for (const score of [101, 140, 100.5, -1, -0.5, '250']) {
      const r = records.setGrade(db, { enrollmentId, score, status: 'approved' }, ADMIN);
      assert.equal(r.ok, false, `${score} must not be accepted`);
      assert.match(r.error, /is outside the allowed range of 0 to 100/);
      assert.match(r.error, new RegExp(String(score).replace('.', '\\.')), 'the message names the value it rejected');
    }
    assert.equal(gradeCount(), before, 'no row was written or changed');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grade_history').get().n, 0, 'and no history either');
  });

  test('a score that is not a number is rejected', () => {
    const db = freshDb();
    const enrollmentId = db.prepare('SELECT enrollment_id FROM enrollments LIMIT 1').get().enrollment_id;
    const before = db.prepare('SELECT COUNT(*) AS n FROM grades').get().n;

    for (const score of ['abc', '', '   ', null, undefined, NaN, '12x', {}, '1e400']) {
      const r = records.setGrade(db, { enrollmentId, score, status: 'approved' }, ADMIN);
      assert.equal(r.ok, false, `${String(score)} must not be accepted`);
      assert.equal(r.error, 'Score must be a number.');
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grades').get().n, before);
    assert.equal(records.setGrade(db, { enrollmentId, score: '78.5', status: 'approved' }, ADMIN).ok, true,
      'a numeric string and a decimal are both acceptable');
  });

  test('the ends of the range are accepted, and an unknown status is refused', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9019', 'Range Student');
    const course = addCourse(db, 'GEO911', 'Range Course', 3);
    const enrollmentId = enroll(db, made.studentId, course, made.semester);

    assert.equal(records.setGrade(db, { enrollmentId, score: 0, status: 'approved' }, ADMIN).band.grade_letter, 'F');
    assert.equal(records.setGrade(db, { enrollmentId, score: 100, status: 'approved' }, ADMIN).band.grade_letter, 'A');
    const bad = records.setGrade(db, { enrollmentId, score: 50, status: 'finalised' }, ADMIN);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /draft, approved or rescinded/);
    assert.equal(db.prepare('SELECT score FROM grades WHERE enrollment_id = ?').get(enrollmentId).score, 100,
      'the refused write left the last accepted score alone');
  });

  test('an enrolment that does not exist is named, not guessed at', () => {
    const db = freshDb();
    assert.match(records.setGrade(db, { enrollmentId: 999999, score: 50 }, ADMIN).error, /No enrolment matches/);
    assert.match(records.setGrade(db, { studentNumber: 'CSC/99/9999', courseCode: 'GEO911', semesterId: 1, score: 50 }, ADMIN).error, /No enrolment matches/);
  });

  test('the range check is also a database constraint, so no caller can bypass it', () => {
    const db = freshDb();
    const grade = db.prepare('SELECT grade_id FROM grades LIMIT 1').get();
    assert.throws(() => db.prepare('UPDATE grades SET score = 140 WHERE grade_id = ?').run(grade.grade_id));
    assert.throws(() => db.prepare("UPDATE grades SET status = 'finalised' WHERE grade_id = ?").run(grade.grade_id));
  });
});

describe('TC13 duplicate attendance', () => {
  test('a second mark for the same student and session needs the correction process', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9020', 'Correction Student');
    const course = addCourse(db, 'GEO912', 'Correction Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const [sessionId] = openSessions(db, course, made.semester, ['R1']);

    const first = records.recordAttendance(db, { sessionId, studentId: made.studentId, status: 'present' }, ADMIN);
    assert.equal(first.ok, true, first.error);
    assert.equal(first.unchanged, undefined);
    assert.equal(first.corrected, undefined);

    const same = records.recordAttendance(db, { sessionId, studentId: made.studentId, status: 'present' }, ADMIN);
    assert.equal(same.ok, true);
    assert.equal(same.unchanged, true, 'the same mark again is a no-op, not an error');

    const blocked = records.recordAttendance(db, { sessionId, studentId: made.studentId, status: 'absent' }, ADMIN);
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /Provide a correction reason/);

    const corrected = records.recordAttendance(db, { sessionId, studentId: made.studentId, status: 'absent', correctionReason: 'Lecturer mis-ticked the register' }, ADMIN);
    assert.equal(corrected.ok, true, corrected.error);
    assert.equal(corrected.corrected, true);
    assert.equal(corrected.previous, 'present');

    const rows = db.prepare('SELECT COUNT(*) AS n FROM attendance WHERE session_id = ? AND student_id = ?').get(sessionId, made.studentId).n;
    assert.equal(rows, 1, 'the correction updates the record instead of adding a second one');
  });

  test('a unique index protects one-record-per-student-per-session from any caller', () => {
    const db = freshDb();
    const row = db.prepare('SELECT session_id, student_id FROM attendance LIMIT 1').get();
    assert.throws(() => db.prepare(`INSERT INTO attendance (session_id, student_id, status, recorded_at)
      VALUES (?, ?, 'absent', ?)`).run(row.session_id, row.student_id, new Date().toISOString()));
  });

  test('a mark is refused for a student who is not enrolled in that course', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9021', 'Not Enrolled');
    const other = addCourse(db, 'GEO913', 'Other Course', 2);
    const [sessionId] = openSessions(db, other, made.semester, ['X1']);
    const r = records.recordAttendance(db, { sessionId, studentId: made.studentId, status: 'present' }, ADMIN);
    assert.equal(r.ok, false);
    assert.match(r.error, /not actively enrolled/);
  });

  test('an unrecognised attendance status, session or student is refused', () => {
    const db = freshDb();
    const session = db.prepare('SELECT session_id FROM attendance_sessions LIMIT 1').get();
    const student = db.prepare('SELECT student_id FROM students LIMIT 1').get();
    assert.match(records.recordAttendance(db, { sessionId: session.session_id, studentId: student.student_id, status: 'maybe' }, ADMIN).error,
      /present, absent, excused or cancelled/);
    assert.match(records.recordAttendance(db, { sessionId: 987654, studentId: student.student_id, status: 'present' }, ADMIN).error,
      /Attendance session not found/);
    assert.match(records.recordAttendance(db, { sessionId: session.session_id, studentId: 987654, status: 'present' }, ADMIN).error,
      /Student not found/);
  });

  test('a duplicate session label for the same course and period is refused', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9022', 'Repeated Label');
    const course = addCourse(db, 'GEO914', 'Label Course', 2);
    const first = records.createAttendanceSession(db, { courseId: course.courseId, semesterId: made.semester.semester_id, sessionLabel: 'Week 1' }, ADMIN);
    assert.equal(first.ok, true);
    const second = records.createAttendanceSession(db, { courseId: course.courseId, semesterId: made.semester.semester_id, sessionLabel: 'Week 1' }, ADMIN);
    assert.equal(second.ok, false);
    assert.match(second.error, /already exists/);
    assert.match(records.createAttendanceSession(db, { courseId: course.courseId, semesterId: made.semester.semester_id, sessionLabel: '   ' }, ADMIN).error,
      /Session label is required/);
  });
});

describe('TC16 audit trail at the service tier', () => {
  test('a grade change is logged with the user, the timestamp and both values', () => {
    const db = freshDb();
    const enrollment = db.prepare(`
      SELECT e.enrollment_id, c.course_code, g.score AS old_score FROM grades g
      JOIN enrollments e ON e.enrollment_id = g.enrollment_id
      JOIN courses c ON c.course_id = e.course_id LIMIT 1`).get();
    const at = '2026-01-13T09:00:00.000Z';
    const r = records.setGrade(db, { enrollmentId: enrollment.enrollment_id, score: 91, status: 'approved' }, ADMIN, { now: at });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.updated, true);

    const entry = db.prepare("SELECT * FROM audit_logs WHERE action = 'grade.update' ORDER BY audit_id DESC LIMIT 1").get();
    assert.equal(entry.username, 'admin');
    assert.equal(entry.user_id, ADMIN.userId);
    assert.equal(entry.time, at, 'the timestamp is the one the caller supplied');
    assert.equal(entry.entity_type, 'grade');
    assert.match(entry.summary, new RegExp(`${enrollment.old_score} to 91`));
    assert.match(entry.summary, new RegExp(enrollment.course_code), 'and names the course it changed');

    const history = db.prepare('SELECT * FROM grade_history WHERE enrollment_id = ? ORDER BY history_id DESC LIMIT 1').get(enrollment.enrollment_id);
    assert.equal(Number(history.old_score), enrollment.old_score);
    assert.equal(Number(history.new_score), 91);
  });

  test('a first grade entry is logged as a creation, not a change', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9023', 'First Entry');
    const course = addCourse(db, 'GEO915', 'First Entry Course', 3);
    const enrollmentId = enroll(db, made.studentId, course, made.semester);
    records.setGrade(db, { enrollmentId, score: 66, status: 'approved' }, ADMIN, { now: '2026-01-13T10:00:00.000Z' });

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'grade.create'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'grade.update'").get().n, 0);
    const history = db.prepare('SELECT * FROM grade_history WHERE enrollment_id = ?').get(enrollmentId);
    assert.equal(history.old_score, null);
    assert.equal(Number(history.new_score), 66);
    assert.equal(history.reason, 'Initial grade entry');
  });

  test('an attendance correction is logged with the reason it was changed', () => {
    const db = freshDb();
    const made = makeStudent(db, 'CSC/25/9024', 'Logged Correction');
    const course = addCourse(db, 'GEO916', 'Logged Course', 2);
    enroll(db, made.studentId, course, made.semester);
    const [sessionId] = openSessions(db, course, made.semester, ['L1']);
    records.recordAttendance(db, { sessionId, studentId: made.studentId, status: 'present' }, ADMIN);
    records.recordAttendance(db, { sessionId, studentId: made.studentId, status: 'absent', correctionReason: 'Student was ill' }, ADMIN);

    const entry = db.prepare("SELECT * FROM audit_logs WHERE action = 'attendance.correct' ORDER BY audit_id DESC LIMIT 1").get();
    assert.equal(entry.username, 'admin');
    assert.match(entry.summary, /present to absent/);
    assert.match(entry.summary, /Student was ill/);
    assert.ok(entry.time);
    assert.equal(entry.entity_type, 'attendance');
  });

  test('a rule change returns the value it moved from and to', () => {
    const db = freshDb();
    const rule = db.prepare("SELECT * FROM alert_rules WHERE rule_type = 'min_gpa'").get();
    const r = setRule(db, rule.rule_id, { thresholdValue: 2.5, active: true });
    assert.equal(r.ok, true, r.error);
    assert.equal(Number(r.before.threshold_value), 2);
    assert.equal(Number(r.after.threshold_value), 2.5);
    assert.equal(Number(db.prepare('SELECT threshold_value FROM alert_rules WHERE rule_id = ?').get(rule.rule_id).threshold_value), 2.5);
  });
});

// ------------------------------------------------------------------ FR14 and exports

describe('FR14 the configured scale governs what a score means', () => {
  test('changing a band re-derives the GPA on the next read', () => {
    const db = freshDb();
    const studentId = studentByNumber(db, 'CSC/21/0412');
    const semester = semesterBySortKey(db, 1);

    const before = semesterGpa(db, studentId, semester);
    assert.equal(before.gpa, 4.57);
    assert.equal(before.totalWeightedPoints, 64);

    db.prepare('UPDATE grade_scale_bands SET grade_point = 4 WHERE grade_letter = ?').run('A');
    const after = semesterGpa(db, studentId, semester);
    assert.equal(after.gpa, 4);
    assert.equal(after.totalWeightedPoints, 56, 'the stored scores are untouched; only their meaning moved');
    assert.equal(db.prepare('SELECT score FROM grades WHERE enrollment_id = ?').get(before.lines[0].enrollmentId).score,
      before.lines[0].score, 'including the score of the first line of the result');
  });

  test('an export of the same period agrees with the dashboard', () => {
    const db = freshDb();
    const student = db.prepare("SELECT * FROM students WHERE student_number = 'CSC/21/0412'").get();
    const semester = semesterBySortKey(db, 1);
    const options = { generatedAt: '2026-01-13T09:00:00.000Z', requestedBy: 'admin (administrator)' };

    const asPrinted = () => {
      const gpa = semesterGpa(db, student.student_id, semester);
      const rows = body(studentGradesCsv(db, student, semester, options));
      const byCourse = new Map(rows.map(r => [r.values[3], { letter: r.values[7], point: r.values[8], units: Number(r.values[5]) }]));
      return { gpa, byCourse };
    };

    const original = asPrinted();
    assert.deepEqual([...original.byCourse.values()].filter(v => v.letter === 'A'),
      original.gpa.lines.filter(l => l.letterGrade === 'A').map(l => ({ letter: 'A', point: String(l.gradePoint), units: l.creditUnits })),
      'before any scale change the export and the dashboard agree');
    assert.equal(original.byCourse.get('MTH101').point, '5');

    db.prepare('UPDATE grade_scale_bands SET grade_point = 4 WHERE grade_letter = ?').run('A');
    const moved = asPrinted();
    assert.equal(moved.gpa.gpa, 4);
    for (const line of moved.gpa.lines.filter(l => l.letterGrade === 'A')) {
      const row = moved.byCourse.get(line.courseCode);
      assert.equal(row.letter, 'A', `${line.courseCode} exports the letter the dashboard shows`);
      assert.equal(row.point, String(line.gradePoint), `${line.courseCode} exports the grade point the dashboard used`);
      assert.equal(row.point, '4');
    }
    assert.equal(moved.byCourse.size, 5);
    assert.match(studentGradesCsv(db, student, semester, options),
      /# Letter grades and grade points are derived from the grade scale in force/, 'and the file says so');
  });

  test('an approved score the new scale cannot classify exports its score and no grade', () => {
    const db = freshDb();
    const student = db.prepare("SELECT * FROM students WHERE student_number = 'CSC/21/0412'").get();
    const semester = semesterBySortKey(db, 1);
    db.prepare('DELETE FROM grade_scale_bands WHERE grade_letter IN (?, ?)').run('A', 'B');

    const csv = studentGradesCsv(db, student, semester, { generatedAt: '2026-01-13T09:00:00.000Z', requestedBy: 'admin' });
    const ungraded = body(csv).filter(r => r.values[9] === 'approved' && r.values[7] === '');
    assert.equal(ungraded.length, 5, 'every score in this period was between 65 and 81, so nothing is covered now');
    for (const row of ungraded) {
      assert.equal(row.values[8], '', 'no grade point either');
      assert.notEqual(row.values[6], '', 'but the score the lecturer entered is still exported');
    }
    assert.equal(semesterGpa(db, student.student_id, semester).available, false, 'the dashboard agrees that there is no GPA');
  });

  test('a scale with a gap or an overlap is reported instead of accepted', () => {
    const scale = loadScale(freshDb());
    assert.equal(scale.length, 6);
    assert.deepEqual(scaleIsSane(scale), [], 'the shipped scale is sound');

    const gapped = scale.filter(b => b.grade_letter !== 'A');
    assert.equal(scaleIsSane(gapped).length, 1);
    assert.match(scaleIsSane(gapped)[0], /above 69 have no band/);

    const overlapped = scale.map(b => (b.grade_letter === 'A' ? { ...b, min_score: 65 } : b));
    assert.equal(scaleIsSane(overlapped).length, 1);
    assert.match(scaleIsSane(overlapped)[0], /Bands B and A overlap/);

    const lowGapped = scale.map(b => (b.grade_letter === 'F' ? { ...b, min_score: 5 } : b));
    assert.match(scaleIsSane(lowGapped)[0], /below 5 have no band/);

    assert.deepEqual(scaleIsSane([]), ['The grade scale has no bands, so no score can be converted to a grade point.']);
  });

  test('classify takes the band that covers the score, and none when the scale does not', () => {
    const scale = loadScale(freshDb());
    assert.equal(classify(scale, 70).grade_letter, 'A');
    assert.equal(classify(scale, 69).grade_letter, 'B');
    assert.equal(classify(scale, 45).grade_letter, 'D');
    assert.equal(classify(scale, 39).grade_letter, 'F');
    assert.equal(classify(scale, 101), null);
    assert.equal(classify(scale, 'not a score'), null);
  });
});

// --------------------------------------------------------------------------- CSV tier

describe('CSV reader and writer used by the upload feature', () => {
  test('a byte-order mark and Windows line endings do not shift the header', () => {
    const parsed = parseCsv('﻿student_number,full_name\r\nCSC/25/0001,Ada Okafor\r\n');
    assert.deepEqual(parsed.headers, ['student_number', 'full_name']);
    assert.equal(parsed.rows.length, 1);
    assert.deepEqual(parsed.rows[0].values, ['CSC/25/0001', 'Ada Okafor']);
  });

  test('quoted fields may contain commas and newlines', () => {
    const parsed = parseCsv('name,notes\n"Adeleke, Bola","first line\nsecond line"\n');
    assert.deepEqual(parsed.rows[0].values, ['Adeleke, Bola', 'first line\nsecond line']);
  });

  test('row numbers point at the line the spreadsheet shows', () => {
    const parsed = parseCsv('student_number\nA\nB\n');
    assert.deepEqual(parsed.rows.map(r => r.rowNumber), [2, 3]);
    assert.equal(parsed.rows[0].values[0], 'A');
  });

  test('an unterminated quote is reported instead of silently swallowed', () => {
    const parsed = parseCsv('a,b\n"oops,2\n');
    assert.equal(parsed.lineErrors.length, 1);
    assert.match(parsed.lineErrors[0].message, /closing quote is missing/);
  });

  test('a blank line in the middle of a file is not a record', () => {
    const parsed = parseCsv('a\n1\n\n2\n');
    assert.deepEqual(parsed.rows.map(r => r.values[0]), ['1', '2']);
    assert.deepEqual(parsed.rows.map(r => r.rowNumber), [2, 4], 'but the row number still points at the right line');
  });

  test('headers are matched whatever case, spacing or punctuation the spreadsheet used', () => {
    const parsed = parseCsv('"Student Number ","FULL-NAME",Credit Units\nA,B,3\n');
    assert.deepEqual(parsed.headers, ['student_number', 'full_name', 'credit_units']);
  });

  test('the writer quotes what needs quoting and doubles the rest', () => {
    const csv = toCsv([{ a: 'x,y', b: 'say "hi"', c: 'plain', d: 'line\nbreak', e: null }],
      [{ header: 'a', get: r => r.a }, { header: 'b', get: r => r.b }, { header: 'c', get: r => r.c },
        { header: 'd', get: r => r.d }, { header: 'e', get: r => r.e }]);
    assert.equal(csv, 'a,b,c,d,e\r\n"x,y","say ""hi""",plain,"line\nbreak",\r\n');
  });

  test('a reader and writer round-trip a field containing every awkward character at once', () => {
    const csv = toCsv([{ note: 'he said "present, not absent"\r\nthen left' }], [{ header: 'note', get: r => r.note }]);
    const parsed = parseCsv(csv);
    assert.deepEqual(parsed.rows[0].values, ['he said "present, not absent"\r\nthen left']);
    assert.deepEqual(parsed.lineErrors, []);
  });
});

// ------------------------------------------------------------- register edits
//
// The register is the administrator's to curate (FR3): names and matric numbers change in the
// real world, and the record that moves is the person, not their history.

describe('student register edits: names and matric numbers', () => {
  test('a name and matric number can be corrected, and the correction is audited', () => {
    const db = freshDb();
    const { studentId } = makeStudent(db, 'CSC/25/0001', 'Ngozi Achike');

    const r = records.updateStudent(db, studentId,
      { fullName: 'Ngozi Achike-Obi', studentNumber: 'CSC/25/0101' }, ADMIN);
    assert.equal(r.ok, true, JSON.stringify(r.errors ?? r));
    assert.equal(r.student.full_name, 'Ngozi Achike-Obi');
    assert.equal(r.student.student_number, 'CSC/25/0101');

    const entry = db.prepare("SELECT * FROM audit_logs WHERE action = 'student.update' AND entity_id = ?")
      .get(String(studentId));
    assert.ok(entry, 'the correction is in the audit trail (FR12)');
    assert.match(entry.summary, /full_name: Ngozi Achike to Ngozi Achike-Obi/);
    assert.match(entry.summary, /student_number: CSC\/25\/0001 to CSC\/25\/0101/);
  });

  test('a matric number already on the register is refused with the other student named', () => {
    const db = freshDb();
    makeStudent(db, 'CSC/25/0001', 'Ngozi Achike');
    const { studentId } = makeStudent(db, 'CSC/25/0002', 'Emeka Obi');

    const r = records.updateStudent(db, studentId, { studentNumber: 'CSC/25/0001' }, ADMIN);
    assert.equal(r.ok, false);
    assert.match(r.errors[0], /already on the register for Ngozi Achike/);

    const stored = db.prepare('SELECT student_number FROM students WHERE student_id = ?').get(studentId);
    assert.equal(stored.student_number, 'CSC/25/0002', 'and the refusal changed nothing');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'student.update'").get().n, 0,
      'a refused edit writes no audit row');
  });

  test('a student may keep their own number, an empty number is refused, and nothing else moves', () => {
    const db = freshDb();
    const { studentId } = makeStudent(db, 'CSC/25/0001', 'Ngozi Achike');

    const same = records.updateStudent(db, studentId, { studentNumber: 'CSC/25/0001' }, ADMIN);
    assert.equal(same.ok, true);
    assert.equal(same.unchanged, true, 'resubmitting the same number is a no-op');

    const blank = records.updateStudent(db, studentId, { studentNumber: '   ' }, ADMIN);
    assert.equal(blank.ok, false);
    assert.match(blank.errors[0], /cannot be empty/);

    const untouched = db.prepare('SELECT student_number, full_name, level FROM students WHERE student_id = ?').get(studentId);
    assert.deepEqual([untouched.student_number, untouched.full_name, untouched.level],
      ['CSC/25/0001', 'Ngozi Achike', 300]);
  });
});

describe('uploads explain themselves: column report and workbook refusal', () => {
  test('headings matched through aliases are reported the way the parser normalised them', () => {
    const db = freshDb();
    const report = importer.preview(db, 'courses', 'Unit Code,Course Name,Units,Dept\nCSC202,Algorithms,3,Computer Science\n');
    assert.equal(report.ok, true, report.error);
    const byKey = Object.fromEntries(report.matchedColumns.map(c => [c.key, c]));
    assert.equal(byKey.course_code.present, true);
    assert.equal(byKey.course_code.matchedHeader, 'unit_code', 'headers are shown as parseCsv normalised them');
    assert.equal(byKey.course_title.matchedHeader, 'course_name');
    assert.equal(byKey.credit_units.matchedHeader, 'units');
    assert.equal(byKey.department.matchedHeader, 'dept');
    assert.deepEqual(report.unmatchedHeaders, []);
    assert.equal(report.canCommit, true);
  });

  test('headings that match nothing name the missing required columns and the headings that were accepted for them', () => {
    const db = freshDb();
    const report = importer.preview(db, 'courses', 'courseid,coursename,credit value\nCSC202,Algorithms,3\n');
    assert.equal(report.ok, true);
    assert.equal(report.canCommit, false);
    const missing = report.matchedColumns.filter(c => c.required && !c.present).map(c => c.key);
    assert.deepEqual(missing, ['course_code', 'course_title', 'credit_units']);
    assert.ok(report.matchedColumns.every(c => Array.isArray(c.aliases) && c.aliases.includes(c.key)),
      'each column in the report carries the headings it would accept');
    assert.deepEqual(report.unmatchedHeaders, ['courseid', 'coursename', 'credit_value'],
      'headings are echoed the way parseCsv normalised them');
    const headerIssues = report.issues.filter(i => i.order === 'header');
    assert.equal(headerIssues.length, 3, 'one issue per missing required column');
    assert.match(headerIssues[0].fix, /course_code/);
    assert.equal(report.totals.validRows, 0, 'with the columns missing, no row can be read');
  });

  test('a zip-signed workbook is refused before the CSV reader can mangle it, in preview and in commit', () => {
    const db = freshDb();
    const zip = 'PK\x03\x04\x14\x00\x06\x00\x08\x00rest-of-the-workbook';
    const refused = importer.preview(db, 'courses', zip);
    assert.equal(refused.ok, false);
    assert.equal(refused.binary, true);
    assert.match(refused.error, /CSV/i);
    const before = db.prepare('SELECT COUNT(*) AS n FROM courses').get().n;
    const commitRefused = importer.commit(db, 'courses', zip, ADMIN);
    assert.equal(commitRefused.ok, false);
    assert.equal(commitRefused.binary, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM courses').get().n, before,
      'the refusal wrote nothing');
  });

  test('legacy OLE workbooks and byte-mangled text are refused too', () => {
    const db = freshDb();
    const ole = importer.preview(db, 'courses', '\u00D0\u00CF\u0011\u00E0compound-file');
    assert.equal(ole.binary, true, 'the OLE magic is recognised');
    const mangled = importer.preview(db, 'courses', 'a,b\n\uFFFD\uFFFD,broken bytes');
    assert.equal(mangled.binary, true, 'decoded-with-replacement text is treated as binary, not silently parsed');
  });
});

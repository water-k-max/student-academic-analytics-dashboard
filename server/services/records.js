import { classify, loadScale, round } from './grading.js';
import { getSetting } from './settings.js';
import * as audit from './audit.js';
import { evaluate as evaluateAlerts } from './alerts.js';

/** Data-access and domain rules for FR3-FR7. Authorisation is enforced in the API tier. */

export function semesterLabel(semester) { return `${semester.academic_year} ${semester.semester_name}`; }

export function getSemester(db, semesterId) {
  return db.prepare('SELECT * FROM semesters WHERE semester_id = ?').get(semesterId) ?? null;
}

export function listSemesters(db) {
  return db.prepare('SELECT * FROM semesters ORDER BY sort_key').all();
}

export function latestSemester(db) {
  return db.prepare('SELECT * FROM semesters ORDER BY sort_key DESC LIMIT 1').get() ?? null;
}

export function currentSemester(db) {
  return db.prepare("SELECT * FROM semesters WHERE status = 'current' ORDER BY sort_key DESC LIMIT 1").get()
    ?? latestSemester(db);
}

export function createSemester(db, { academicYear, semesterName, dateStarted, dateEnded, status = 'planned' }, actor) {
  if (!academicYear || !semesterName) return { ok: false, error: 'Academic year and semester name are required.' };
  if (!['First', 'Second'].includes(semesterName)) return { ok: false, error: "Semester name must be 'First' or 'Second'." };
  const exists = db.prepare('SELECT semester_id FROM semesters WHERE academic_year = ? AND semester_name = ?')
    .get(academicYear, semesterName);
  if (exists) return { ok: false, error: 'That academic year and semester already exists.' };
  const max = db.prepare('SELECT COALESCE(MAX(sort_key), 0) AS m FROM semesters').get().m;
  const r = db.prepare(`INSERT INTO semesters (academic_year, semester_name, date_started, date_ended, sort_key, status)
    VALUES (?, ?, ?, ?, ?, ?)`).run(academicYear, semesterName, dateStarted ?? null, dateEnded ?? null, max + 1, status);
  audit.record(db, { actor, action: 'semester.create', entityType: 'semester', entityId: r.lastInsertRowid,
    summary: `Created semester ${academicYear} ${semesterName}` });
  return { ok: true, semesterId: Number(r.lastInsertRowid) };
}

export function listCourses(db, { semesterId = null } = {}) {
  if (semesterId) {
    return db.prepare(`
      SELECT c.*, e.enrollment_id
      FROM courses c
      JOIN enrollments e ON e.course_id = c.course_id
      WHERE e.semester_id = ?
      GROUP BY c.course_id
      ORDER BY c.course_code`).all(semesterId);
  }
  return db.prepare('SELECT * FROM courses ORDER BY course_code').all();
}

export function upsertCourse(db, { courseCode, courseTitle, creditUnits, department }, actor) {
  const code = String(courseCode ?? '').trim().toUpperCase();
  const units = Number(creditUnits);
  if (!code) return { ok: false, error: 'Course code is required.' };
  if (!Number.isFinite(units) || units <= 0) return { ok: false, error: 'Credit units must be greater than zero (4.3.2).' };
  if (!courseTitle) return { ok: false, error: 'Course title is required.' };
  const existing = db.prepare('SELECT course_id FROM courses WHERE course_code = ?').get(code);
  if (existing) {
    db.prepare('UPDATE courses SET course_title = ?, credit_units = ?, department = ? WHERE course_id = ?')
      .run(courseTitle, units, department ?? '', existing.course_id);
    audit.record(db, { actor, action: 'course.update', entityType: 'course', entityId: existing.course_id,
      summary: `Updated course ${code} (${units} units)` });
    return { ok: true, courseId: existing.course_id, updated: true };
  }
  const r = db.prepare('INSERT INTO courses (course_code, course_title, credit_units, department) VALUES (?, ?, ?, ?)')
    .run(code, courseTitle, units, department ?? '');
  audit.record(db, { actor, action: 'course.create', entityType: 'course', entityId: r.lastInsertRowid,
    summary: `Created course ${code} (${units} units)` });
  return { ok: true, courseId: Number(r.lastInsertRowid), created: true };
}

export function listStudents(db, { search = null, department = null, status = null, limit = 100, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (search) { where.push('(s.full_name LIKE ? OR s.student_number LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }
  if (department) { where.push('s.department = ?'); params.push(department); }
  if (status) { where.push('s.status = ?'); params.push(status); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT s.*, u.username, u.status AS account_status,
           (SELECT COUNT(*) FROM student_advisers sa WHERE sa.student_id = s.student_id) AS adviser_count
    FROM students s LEFT JOIN users u ON u.user_id = s.user_id
    ${clause} ORDER BY s.full_name LIMIT ? OFFSET ?`)
    .all(...params, Math.min(Math.max(Number(limit) || 100, 1), 500), Math.max(Number(offset) || 0, 0));
  const total = db.prepare(`SELECT COUNT(*) AS n FROM students s ${clause}`).get(...params).n;
  return { rows, total, limit, offset };
}

export function getStudent(db, studentId) {
  return db.prepare(`
    SELECT s.*, u.username, u.email, u.status AS account_status, u.role
    FROM students s LEFT JOIN users u ON u.user_id = s.user_id
    WHERE s.student_id = ?`).get(studentId) ?? null;
}

export function findStudentByNumber(db, studentNumber) {
  return db.prepare('SELECT * FROM students WHERE student_number = ?').get(String(studentNumber ?? '').trim()) ?? null;
}

export function createStudent(db, payload, actor, { now = new Date().toISOString() } = {}) {
  const number = String(payload.studentNumber ?? '').trim();
  const name = String(payload.fullName ?? '').trim();
  const level = Number(payload.level);
  const errors = [];
  if (!number) errors.push('Student number is required.');
  if (!name) errors.push('Full name is required.');
  if (!payload.department) errors.push('Department is required.');
  if (!payload.programme) errors.push('Programme is required.');
  if (!Number.isFinite(level) || level < 100 || level > 700) errors.push('Level must be between 100 and 700.');
  if (errors.length) return { ok: false, errors };
  if (findStudentByNumber(db, number)) return { ok: false, errors: [`Student number ${number} already exists.`] };

  const r = db.prepare(`
    INSERT INTO students (user_id, student_number, full_name, department, programme, level, status, created_at)
    VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)`)
    .run(number, name, payload.department, payload.programme, level, payload.status ?? 'active', now);
  const studentId = Number(r.lastInsertRowid);
  if (payload.adviserUserId) assignAdviser(db, studentId, payload.adviserUserId, actor, { now });
  audit.record(db, { actor, action: 'student.create', entityType: 'student', entityId: studentId,
    summary: `Created student ${name} (${number})`, now });
  return { ok: true, studentId };
}

export function updateStudent(db, studentId, changes, actor, { now = new Date().toISOString() } = {}) {
  const before = getStudent(db, studentId);
  if (!before) return { ok: false, errors: ['Student not found.'] };
  const fields = { fullName: 'full_name', studentNumber: 'student_number', department: 'department',
    programme: 'programme', level: 'level', status: 'status' };
  const sets = [];
  const params = [];
  const changed = [];

  // A renumbered matric that collides would otherwise surface as the database's raw UNIQUE
  // error (an unhandled failure), so the register answers for itself first.
  if (changes.studentNumber !== undefined) {
    const number = String(changes.studentNumber).trim();
    if (!number) return { ok: false, errors: ['Student number cannot be empty.'] };
    const clash = findStudentByNumber(db, number);
    if (clash && clash.student_id !== Number(studentId)) {
      return { ok: false, errors: [`Student number ${number} is already on the register for ${clash.full_name}.`] };
    }
  }
  for (const [key, column] of Object.entries(fields)) {
    if (changes[key] === undefined) continue;
    let value = changes[key];
    if (key === 'level') {
      value = Number(value);
      if (!Number.isFinite(value) || value < 100 || value > 700) return { ok: false, errors: ['Level must be between 100 and 700.'] };
    }
    if (key === 'status' && !['active', 'inactive', 'graduated'].includes(value)) {
      return { ok: false, errors: ['Status must be active, inactive or graduated.'] };
    }
    if (key === 'studentNumber') value = String(value).trim();
    if (before[column] === value) continue;
    sets.push(`${column} = ?`);
    params.push(value);
    changed.push(`${column}: ${before[column]} to ${value}`);
  }
  if (!sets.length) return { ok: true, unchanged: true, student: before };
  db.prepare(`UPDATE students SET ${sets.join(', ')} WHERE student_id = ?`).run(...params, studentId);
  // FR12: "Major changes to ... student records" are recorded, and 3.8.3 says deactivation is
  // an admin action that must be traceable.
  audit.record(db, { actor, action: 'student.update', entityType: 'student', entityId: studentId,
    summary: `Updated ${before.full_name} (${before.student_number}): ${changed.join('; ')}`, now });
  return { ok: true, student: getStudent(db, studentId), changed };
}

/** FR3 - deactivate rather than delete, so the academic history stays intact. */
export function deactivateStudent(db, studentId, actor, { now = new Date().toISOString() } = {}) {
  const student = getStudent(db, studentId);
  if (!student) return { ok: false, error: 'Student not found.' };
  db.prepare("UPDATE students SET status = 'inactive' WHERE student_id = ?").run(studentId);
  if (student.user_id) db.prepare("UPDATE users SET status = 'inactive' WHERE user_id = ?").run(student.user_id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(student.user_id ?? -1);
  audit.record(db, { actor, action: 'student.deactivate', entityType: 'student', entityId: studentId,
    summary: `Deactivated ${student.full_name} (${student.student_number})${student.user_id ? ' and closed their sign-in' : ''}`, now });
  return { ok: true };
}

export function assignAdviser(db, studentId, adviserUserId, actor, { now = new Date().toISOString() } = {}) {
  const adviser = db.prepare("SELECT user_id, role, full_name FROM users WHERE user_id = ? AND status = 'active'").get(adviserUserId);
  if (!adviser) return { ok: false, error: 'Adviser account not found or not active.' };
  if (adviser.role !== 'lecturer') return { ok: false, error: 'Only lecturer accounts can be assigned as advisers.' };
  const r = db.prepare(`INSERT INTO student_advisers (student_id, adviser_id, assigned_at, assigned_by)
    VALUES (?, ?, ?, ?) ON CONFLICT(student_id, adviser_id) DO NOTHING`)
    .run(studentId, adviserUserId, now, actor?.userId ?? null);
  if (r.changes) {
    audit.record(db, { actor, action: 'adviser.assign', entityType: 'student', entityId: studentId,
      summary: `Assigned adviser ${adviser.full_name} to student ${studentId}`, now });
  }
  return { ok: true, assigned: r.changes > 0 };
}

export function advisersFor(db, studentId) {
  return db.prepare(`
    SELECT u.user_id, u.full_name, u.email, sa.assigned_at
    FROM student_advisers sa JOIN users u ON u.user_id = sa.adviser_id
    WHERE sa.student_id = ? ORDER BY u.full_name`).all(studentId);
}

/**
 * 3.8.2 + TC14: the scope every read endpoint uses. A student sees only their own record, a
 * lecturer only assigned students, an administrator everything. Nothing about this is decided
 * in the browser.
 */
export function scopedStudentIds(db, principal) {
  if (principal.role === 'administrator') {
    return { all: true, ids: null };
  }
  if (principal.role === 'student') {
    return { all: false, ids: principal.studentId ? [principal.studentId] : [] };
  }
  const rows = db.prepare('SELECT student_id FROM student_advisers WHERE adviser_id = ?').all(principal.userId);
  return { all: false, ids: rows.map(r => r.student_id) };
}

export function canViewStudent(db, principal, studentId) {
  const scope = scopedStudentIds(db, principal);
  if (scope.all) return true;
  return scope.ids.includes(Number(studentId));
}

export function ensureEnrollment(db, studentId, courseId, semesterId, { now = new Date().toISOString(), status = 'active' } = {}) {
  const existing = db.prepare(
    'SELECT * FROM enrollments WHERE student_id = ? AND course_id = ? AND semester_id = ?'
  ).get(studentId, courseId, semesterId);
  if (existing) return { enrollmentId: existing.enrollment_id, created: false };
  const r = db.prepare('INSERT INTO enrollments (student_id, course_id, semester_id, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(studentId, courseId, semesterId, status, now);
  return { enrollmentId: Number(r.lastInsertRowid), created: true };
}

/**
 * FR5 / TC12 - grade entry. Range checking happens here and again as a database CHECK, so an
 * out-of-range score cannot be stored by any caller.
 */
export function setGrade(db, { enrollmentId, studentNumber, courseCode, semesterId, score, status }, actor, options = {}) {
  const now = options.now ?? new Date().toISOString();
  const raw = score;
  const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim();
  const value = Number(text);

  // Number('') and Number('   ') are both 0, so an empty spreadsheet cell would otherwise be
  // filed as a genuine score of zero, which grades as an F.
  if (text === '' || !Number.isFinite(value)) {
    return { ok: false, error: 'Score must be a number.' };
  }
  if (value < 0 || value > 100) {
    return { ok: false, error: `Score ${value} is outside the allowed range of 0 to 100.` };
  }
  if (status && !['draft', 'approved', 'rescinded'].includes(status)) {
    return { ok: false, error: 'Grade status must be draft, approved or rescinded.' };
  }

  let enrollment = null;
  if (enrollmentId) {
    enrollment = db.prepare('SELECT * FROM enrollments WHERE enrollment_id = ?').get(enrollmentId);
  } else if (studentNumber && courseCode && semesterId) {
    enrollment = db.prepare(`
      SELECT e.* FROM enrollments e
      JOIN students s ON s.student_id = e.student_id
      JOIN courses c ON c.course_id = e.course_id
      WHERE s.student_number = ? AND c.course_code = ? AND e.semester_id = ?`)
      .get(String(studentNumber).trim(), String(courseCode).trim().toUpperCase(), semesterId);
  }
  if (!enrollment) return { ok: false, error: 'No enrolment matches that student, course and semester.' };

  const scale = options.scale ?? loadScale(db);
  const band = classify(scale, value);
  if (!band) return { ok: false, error: `Score ${value} does not match any band in the configured grade scale.` };

  const roundDp = getSetting(db, 'gpa.round_dp') ?? 2;
  const existing = db.prepare('SELECT * FROM grades WHERE enrollment_id = ?').get(enrollment.enrollment_id);
  const nextStatus = status ?? 'approved';

  if (existing) {
    db.prepare(`UPDATE grades SET score = ?, letter_grade = ?, grade_point = ?, status = ?,
                approved_by = ?, updated_at = ? WHERE grade_id = ?`)
      .run(round(value, 2), band.grade_letter, band.grade_point, nextStatus, actor?.userId ?? null, now, existing.grade_id);
    db.prepare(`INSERT INTO grade_history (enrollment_id, old_score, new_score, old_letter, new_letter, reason, changed_by, changed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(enrollment.enrollment_id, existing.score, value, existing.letter_grade, band.grade_letter,
        options.reason ?? null, actor?.userId ?? null, now);
  } else {
    db.prepare(`INSERT INTO grades (enrollment_id, score, letter_grade, grade_point, status, approved_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(enrollment.enrollment_id, round(value, 2), band.grade_letter, band.grade_point, nextStatus,
        actor?.userId ?? null, now, now);
    db.prepare(`INSERT INTO grade_history (enrollment_id, old_score, new_score, old_letter, new_letter, reason, changed_by, changed_at)
                VALUES (?, NULL, ?, NULL, ?, ?, ?, ?)`)
      .run(enrollment.enrollment_id, value, band.grade_letter, options.reason ?? 'Initial grade entry', actor?.userId ?? null, now);
  }

  const detail = db.prepare(`
    SELECT s.full_name, s.student_number, c.course_code, sm.academic_year, sm.semester_name, e.enrollment_id
    FROM enrollments e
    JOIN students s ON s.student_id = e.student_id
    JOIN courses c ON c.course_id = e.course_id
    JOIN semesters sm ON sm.semester_id = e.semester_id
    WHERE e.enrollment_id = ?`).get(enrollment.enrollment_id);

  audit.record(db, {
    actor,
    action: existing ? 'grade.update' : 'grade.create',
    entityType: 'grade', entityId: existing?.grade_id ?? enrollment.enrollment_id,
    summary: existing
      ? `Grade changed for ${detail.full_name}, ${detail.course_code} (${detail.academic_year} ${detail.semester_name}): ${existing.score} to ${value}`
      : `Grade recorded for ${detail.full_name}, ${detail.course_code} (${detail.academic_year} ${detail.semester_name}): ${value} (${band.grade_letter})`,
    now
  });

  return { ok: true, updated: Boolean(existing), band, enrollment, detail };
}

export function createAttendanceSession(db, { courseId, semesterId, sessionDate, sessionLabel }, actor, options = {}) {
  const now = options.now ?? new Date().toISOString();
  const label = String(sessionLabel ?? '').trim();
  if (!label) return { ok: false, error: 'Session label is required.' };
  const exists = db.prepare(
    'SELECT session_id FROM attendance_sessions WHERE course_id = ? AND semester_id = ? AND session_label = ?')
    .get(courseId, semesterId, label);
  if (exists) return { ok: false, error: 'That session label already exists for this course and semester.', sessionId: exists.session_id };
  const r = db.prepare(`INSERT INTO attendance_sessions (course_id, semester_id, session_date, session_label, status)
    VALUES (?, ?, ?, ?, 'scheduled')`).run(courseId, semesterId, sessionDate ?? null, label);
  audit.record(db, { actor, action: 'attendance.session', entityType: 'attendance_session', entityId: r.lastInsertRowid,
    summary: `Opened attendance session ${label} (course ${courseId}, semester ${semesterId})`, now });
  return { ok: true, sessionId: Number(r.lastInsertRowid) };
}

/** FR7 / TC13 - one record per student per session; corrections go through the controlled path. */
export function recordAttendance(db, { sessionId, studentId, status, note, correctionReason }, actor, options = {}) {
  const now = options.now ?? new Date().toISOString();
  if (!['present', 'absent', 'excused', 'cancelled'].includes(status)) {
    return { ok: false, error: 'Attendance status must be present, absent, excused or cancelled.' };
  }
  const session = db.prepare('SELECT * FROM attendance_sessions WHERE session_id = ?').get(sessionId);
  if (!session) return { ok: false, error: 'Attendance session not found.' };
  const student = db.prepare('SELECT * FROM students WHERE student_id = ?').get(studentId);
  if (!student) return { ok: false, error: 'Student not found.' };
  const enrolled = db.prepare(
    'SELECT enrollment_id FROM enrollments WHERE student_id = ? AND course_id = ? AND semester_id = ? AND status = ?')
    .get(studentId, session.course_id, session.semester_id, 'active');
  if (!enrolled) return { ok: false, error: `${student.full_name} is not actively enrolled in that course and semester.` };

  const existing = db.prepare('SELECT * FROM attendance WHERE session_id = ? AND student_id = ?').get(sessionId, studentId);
  if (existing && existing.status === status) {
    return { ok: true, unchanged: true, attendanceId: existing.attendance_id };
  }
  if (existing && !correctionReason) {
    // 3.11.2 / FR13: an error is corrected through a controlled process, so the reason is kept.
    return { ok: false, error: 'A record already exists for this student and session. Provide a correction reason to change it (FR13).' };
  }
  if (existing) {
    db.prepare('UPDATE attendance SET status = ?, note = ?, recorded_by = ?, recorded_at = ? WHERE attendance_id = ?')
      .run(status, note ?? existing.note, actor?.userId ?? null, now, existing.attendance_id);
    audit.record(db, { actor, action: 'attendance.correct', entityType: 'attendance', entityId: existing.attendance_id,
      summary: `Attendance corrected for ${student.full_name} (${student.student_number}), session ${existing.attendance_id}: ${existing.status} to ${status}. Reason: ${correctionReason}`, now });
    return { ok: true, corrected: true, attendanceId: existing.attendance_id, previous: existing.status };
  }
  const r = db.prepare(`INSERT INTO attendance (session_id, student_id, status, note, recorded_by, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(sessionId, studentId, status, note ?? null, actor?.userId ?? null, now);
  audit.record(db, { actor, action: 'attendance.record', entityType: 'attendance', entityId: r.lastInsertRowid,
    summary: `Attendance recorded for ${student.full_name} (${student.student_number}) as ${status}`, now });
  return { ok: true, attendanceId: Number(r.lastInsertRowid) };
}

/** Convenience for the API: rewrite every grade of a semester, then re-check the rules. */
export function reevaluatePeriod(db, semester, studentIds, actor, options = {}) {
  const created = [];
  for (const studentId of studentIds) {
    const result = evaluateAlerts(db, studentId, semester, options);
    created.push(...result.created.map(c => ({ ...c, studentId })));
  }
  if (created.length) {
    audit.record(db, { actor, action: 'alert.evaluate', entityType: 'semester', entityId: semester.semester_id,
      summary: `Raised ${created.length} new alert(s) for ${semesterLabel(semester)}`, now: options.now });
  }
  return created;
}

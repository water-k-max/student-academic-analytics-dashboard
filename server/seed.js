import { migrate } from './config.js';
import { hashPassword } from './auth.js';
import { ensureDefaultSettings } from './services/settings.js';
import { classify, loadScale } from './services/grading.js';
import * as audit from './services/audit.js';
import { evaluate as evaluateAlerts } from './services/alerts.js';

/**
 * Demonstration data. 3.13 requires fake or de-identified records for demonstrations, so the
 * three students below are invented, the matriculation numbers are synthetic and no real
 * academic record is stored. The figures mirror the sample set the console prototype used, so
 * a GPA computed here can be checked against the same arithmetic by hand.
 */

const SESSIONS_PER_COURSE = 12;

const SCALE = [
  { letter: 'A', point: 5, min: 70, max: 100 },
  { letter: 'B', point: 4, min: 60, max: 69 },
  { letter: 'C', point: 3, min: 50, max: 59 },
  { letter: 'D', point: 2, min: 45, max: 49 },
  { letter: 'E', point: 1, min: 40, max: 44 },
  { letter: 'F', point: 0, min: 0, max: 39 }
];

const RULES = [
  { rule_type: 'min_gpa', threshold_value: 2.0, description: 'A semester GPA below 2.00 on the 5.0 scale.' },
  { rule_type: 'min_attendance', threshold_value: 75, description: 'Course attendance below 75% of eligible sessions.' },
  { rule_type: 'gpa_drop', threshold_value: 0.5, description: 'A fall of 0.50 GPA points or more against the previous semester.' }
];

const SEMESTERS = [
  { academic_year: '2023/24', semester_name: 'First', date_started: '2023-09-15', date_ended: '2024-04-30' },
  { academic_year: '2023/24', semester_name: 'Second', date_started: '2024-05-06', date_ended: '2024-09-27' },
  { academic_year: '2024/25', semester_name: 'First', date_started: '2024-10-01', date_ended: '2025-04-25' },
  { academic_year: '2024/25', semester_name: 'Second', date_started: '2025-05-05', date_ended: '2025-09-26' }
];

const COURSES = [
  [['MTH101', 'Calculus I', 3], ['CSC101', 'Introduction to Computing', 3], ['PHY101', 'Mechanics', 3], ['GST101', 'Use of English', 2], ['STA101', 'Statistics I', 3]],
  [['MTH102', 'Calculus II', 3], ['CSC102', 'Programming Basics', 3], ['PHY102', 'Electricity', 3], ['GST102', 'Philosophy', 2], ['STA102', 'Statistics II', 3]],
  [['CSC201', 'Data Structures', 3], ['MTH201', 'Linear Algebra', 3], ['CSC203', 'Databases', 3], ['GST201', 'Entrepreneurship', 2], ['STA201', 'Probability', 3]],
  [['CSC202', 'Algorithms', 3], ['CSC204', 'Operating Systems', 3], ['MTH202', 'Numerical Methods', 3], ['CSC206', 'Web Development', 2], ['STA202', 'Inference', 3]]
];

const STUDENTS = [
  { no: 'CSC/21/0412', name: 'Ada Okafor', level: 300, username: 'ada.okafor',
    scores: [[78, 72, 69, 81, 65], [74, 70, 66, 71, 62], [68, 58, 55, 60, 52], [52, 45, 48, 50, 41]],
    attended: [[11, 12, 11, 12, 10], [11, 11, 10, 11, 10], [10, 9, 10, 9, 9], [8, 7, 9, 8, 6]] },
  { no: 'CSC/21/0388', name: 'Tunde Bello', level: 300, username: 'tunde.bello',
    scores: [[71, 75, 68, 72, 80], [73, 77, 70, 74, 78], [76, 72, 79, 71, 75], [78, 80, 74, 77, 82]],
    attended: [[12, 11, 12, 12, 11], [12, 11, 12, 12, 11], [12, 12, 11, 12, 11], [12, 11, 12, 12, 12]] },
  { no: 'CSC/21/0455', name: 'Chioma Eze', level: 300, username: 'chioma.eze',
    scores: [[45, 50, 48, 52, 40], [50, 55, 52, 58, 46], [58, 62, 55, 60, 57], [64, 68, 60, 66, 63]],
    attended: [[9, 8, 9, 10, 8], [9, 9, 8, 9, 9], [9, 10, 9, 9, 10], [8, 9, 9, 9, 8]] }
];

const DEPARTMENT = 'Computer Science';
const PROGRAMME = 'BSc Computer Science';

export function seed(db, { demoPasswords = true } = {}) {
  migrate(db);
  const now = new Date().toISOString();
  const passwords = {
    administrator: process.env.SEED_ADMIN_PASSWORD ?? 'Admin#2026',
    lecturer: process.env.SEED_LECTURER_PASSWORD ?? 'Lecturer#2026',
    student: process.env.SEED_STUDENT_PASSWORD ?? 'Student#2026'
  };

  const already = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (already > 0 && !demoPasswords) return { seeded: false, reason: 'database already has accounts' };

  db.exec('BEGIN');
  let admin;
  let lecturer;
  try {
    if (db.prepare('SELECT COUNT(*) AS n FROM grade_scale_bands').get().n === 0) {
      const insert = db.prepare('INSERT INTO grade_scale_bands (grade_letter, grade_point, min_score, max_score, eligible) VALUES (?, ?, ?, ?, 1)');
      for (const b of SCALE) insert.run(b.letter, b.point, b.min, b.max);
    }
    if (db.prepare('SELECT COUNT(*) AS n FROM alert_rules').get().n === 0) {
      const insert = db.prepare('INSERT INTO alert_rules (rule_type, threshold_value, active, description) VALUES (?, ?, 1, ?)');
      for (const r of RULES) insert.run(r.rule_type, r.threshold_value, r.description);
    }

    admin = createUser(db, 'admin', 'System Administrator', 'administrator', passwords.administrator, now);
    lecturer = createUser(db, 'lecturer1', 'Dr. Emeka Nwosu', 'lecturer', passwords.lecturer, now);

    const semesterIds = SEMESTERS.map((s, i) => db.prepare(`
      INSERT INTO semesters (academic_year, semester_name, date_started, date_ended, sort_key, status)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(s.academic_year, s.semester_name, s.date_started, s.date_ended, i + 1,
        i === SEMESTERS.length - 1 ? 'current' : 'closed').lastInsertRowid);

    const courseIds = [];
    for (const group of COURSES) {
      courseIds.push(group.map(([code, title, units]) => db.prepare(
        'INSERT INTO courses (course_code, course_title, credit_units, department) VALUES (?, ?, ?, ?)')
        .run(code, title, units, DEPARTMENT).lastInsertRowid));
    }

    const studentIds = STUDENTS.map(student => {
      const studentId = db.prepare(`
        INSERT INTO students (user_id, student_number, full_name, department, programme, level, status, created_at)
        VALUES (NULL, ?, ?, ?, ?, ?, 'active', ?)`)
        .run(student.no, student.name, DEPARTMENT, PROGRAMME, student.level, now).lastInsertRowid;
      const userId = createUser(db, student.username, student.name, 'student', passwords.student, now);
      db.prepare('UPDATE students SET user_id = ? WHERE student_id = ?').run(userId, studentId);
      db.prepare('INSERT INTO student_advisers (student_id, adviser_id, assigned_at, assigned_by) VALUES (?, ?, ?, ?)')
        .run(studentId, lecturer, now, admin);
      return studentId;
    });

    // Sessions are a property of a course in a semester, not of a student, so they are opened
    // once and then shared by every enrolment's attendance rows.
    const sessionIdsByCourse = COURSES.map((group, m) => group.map((_, c) => {
      const ids = [];
      for (let n = 1; n <= SESSIONS_PER_COURSE; n++) {
        ids.push(db.prepare(`
          INSERT INTO attendance_sessions (course_id, semester_id, session_label, status)
          VALUES (?, ?, ?, 'scheduled')`)
          .run(courseIds[m][c], semesterIds[m], `Session ${n}`).lastInsertRowid);
      }
      return ids;
    }));

    const scale = loadScale(db);
    for (let s = 0; s < STUDENTS.length; s++) {
      for (let m = 0; m < SEMESTERS.length; m++) {
        for (let c = 0; c < COURSES[m].length; c++) {
          const enrollmentId = db.prepare(
            'INSERT INTO enrollments (student_id, course_id, semester_id, status, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(studentIds[s], courseIds[m][c], semesterIds[m], 'active', now).lastInsertRowid;
          const score = STUDENTS[s].scores[m][c];
          const band = classify(scale, score);
          db.prepare(`
            INSERT INTO grades (enrollment_id, score, letter_grade, grade_point, status, approved_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'approved', ?, ?, ?)`)
            .run(enrollmentId, score, band.grade_letter, band.grade_point, admin, now, now);

          const attended = STUDENTS[s].attended[m][c];
          sessionIdsByCourse[m][c].forEach((sessionId, index) => {
            db.prepare(`
              INSERT INTO attendance (session_id, student_id, status, recorded_by, recorded_at)
              VALUES (?, ?, ?, ?, ?)`)
              .run(sessionId, studentIds[s], index < attended ? 'present' : 'absent', lecturer, now);
          });
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  ensureDefaultSettings(db);

  const current = db.prepare("SELECT * FROM semesters WHERE status = 'current'").get();
  let raised = 0;
  if (current) {
    for (const { student_id } of db.prepare("SELECT student_id FROM students WHERE status = 'active'").all()) {
      raised += evaluateAlerts(db, student_id, current, { now }).created.length;
    }
  }

  audit.record(db, { actor: { userId: admin, username: 'admin' }, action: 'system.seed', entityType: 'system', entityId: null,
    summary: `Loaded demonstration data: ${STUDENTS.length} students, ${SEMESTERS.length} semesters, ${raised} alert(s) raised`, now });

  return {
    seeded: true,
    accounts: [
      { username: 'admin', role: 'administrator', password: passwords.administrator },
      { username: 'lecturer1', role: 'lecturer', password: passwords.lecturer },
      ...STUDENTS.map(s => ({ username: s.username, role: 'student', password: passwords.student }))
    ],
    alertsRaised: raised
  };
}

function createUser(db, username, fullName, role, password, now) {
  const existing = db.prepare('SELECT user_id FROM users WHERE username = ?').get(username);
  if (existing) return existing.user_id;
  return Number(db.prepare(`
    INSERT INTO users (username, email, password_hash, full_name, role, status, created_at)
    VALUES (?, NULL, ?, ?, ?, 'active', ?)`)
    .run(username, hashPassword(password), fullName, role, now).lastInsertRowid);
}

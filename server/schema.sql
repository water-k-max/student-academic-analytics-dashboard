-- ============================================================================
-- Student Academic Analytics Dashboard - data tier (design doc section 3.10.1)
-- SQLite dialect. Every table below maps to a table named in 3.10.1; the ones
-- marked EXTENSION are additions the same document requires elsewhere (FR14,
-- 3.11.2, 3.8.2, 3.10.2) but does not name. See README "Schema deviations".
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 3.10.1 Users (user_id PK, username/email, password hash, role, status, created_at)
CREATE TABLE IF NOT EXISTS users (
  user_id        INTEGER PRIMARY KEY,
  username       TEXT    NOT NULL UNIQUE,
  email          TEXT,
  password_hash  TEXT    NOT NULL,           -- scrypt, never plaintext (3.13)
  full_name      TEXT    NOT NULL,
  role           TEXT    NOT NULL CHECK (role IN ('student','lecturer','administrator')),
  status         TEXT    NOT NULL CHECK (status IN ('active','inactive')) DEFAULT 'active',
  created_at     TEXT    NOT NULL,
  last_login_at  TEXT
);

-- 3.10.1 Students (student_id PK, user_id FK, student number, full name, department, programme, level)
CREATE TABLE IF NOT EXISTS students (
  student_id     INTEGER PRIMARY KEY,
  user_id        INTEGER UNIQUE REFERENCES users(user_id) ON DELETE SET NULL,
  student_number TEXT    NOT NULL UNIQUE,
  full_name      TEXT    NOT NULL,
  department     TEXT    NOT NULL,
  programme      TEXT    NOT NULL,
  level          INTEGER NOT NULL CHECK (level BETWEEN 100 AND 700),
  status         TEXT    NOT NULL CHECK (status IN ('active','inactive','graduated')) DEFAULT 'active',
  created_at     TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_students_number ON students(student_number);
CREATE INDEX IF NOT EXISTS idx_students_dept   ON students(department);

-- 3.10.1 Courses (course_id PK, course code, course title, credit units, department)
CREATE TABLE IF NOT EXISTS courses (
  course_id     INTEGER PRIMARY KEY,
  course_code   TEXT    NOT NULL UNIQUE,
  course_title  TEXT    NOT NULL,
  credit_units  REAL    NOT NULL CHECK (credit_units > 0),   -- 4.3.2 rejects invalid credit units
  department    TEXT    NOT NULL,
  status        TEXT    NOT NULL CHECK (status IN ('active','inactive')) DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_courses_code ON courses(course_code);

-- 3.10.1 Semesters (semester_id PK, academic year, semester name, date started, date ended)
CREATE TABLE IF NOT EXISTS semesters (
  semester_id    INTEGER PRIMARY KEY,
  academic_year  TEXT    NOT NULL,
  semester_name  TEXT    NOT NULL CHECK (semester_name IN ('First','Second')),
  date_started   TEXT,
  date_ended     TEXT,
  sort_key       INTEGER NOT NULL UNIQUE,     -- chronological order for 3.11.3
  status         TEXT    NOT NULL CHECK (status IN ('planned','current','closed')) DEFAULT 'planned',
  UNIQUE (academic_year, semester_name)
);
CREATE INDEX IF NOT EXISTS idx_semesters_sort ON semesters(sort_key);

-- 3.10.1 Enrollments (enrollment_id PK, student_id FK, course_id FK, semester_id FK, status)
CREATE TABLE IF NOT EXISTS enrollments (
  enrollment_id INTEGER PRIMARY KEY,
  student_id    INTEGER NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  course_id     INTEGER NOT NULL REFERENCES courses(course_id)  ON DELETE CASCADE,
  semester_id   INTEGER NOT NULL REFERENCES semesters(semester_id) ON DELETE CASCADE,
  status        TEXT    NOT NULL CHECK (status IN ('active','withdrawn','cancelled')) DEFAULT 'active',
  created_at    TEXT    NOT NULL,
  UNIQUE (student_id, course_id, semester_id)   -- 3.10.2: no duplicate enrolment
);
CREATE INDEX IF NOT EXISTS idx_enroll_student  ON enrollments(student_id, semester_id);
CREATE INDEX IF NOT EXISTS idx_enroll_course   ON enrollments(course_id, semester_id);

-- EXTENSION (FR14, 3.5 "grading rules"): configurable grade-point mapping.
-- Replaces the prototype's hardcoded gp()/grade() functions.
CREATE TABLE IF NOT EXISTS grade_scale_bands (
  band_id      INTEGER PRIMARY KEY,
  grade_letter TEXT    NOT NULL,
  grade_point  REAL    NOT NULL CHECK (grade_point >= 0),
  min_score    REAL    NOT NULL CHECK (min_score >= 0),
  max_score    REAL    NOT NULL CHECK (max_score <= 100),
  eligible     INTEGER NOT NULL DEFAULT 1,     -- 0 = counted in units but earns no points, if policy needs it
  UNIQUE (grade_letter, grade_point)
);

-- EXTENSION (FR14, 3.11.1 rounding rules, 3.11.2 absence rules): institution settings.
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  value_type TEXT NOT NULL CHECK (value_type IN ('number','string','boolean')) DEFAULT 'string',
  description TEXT,
  updated_at TEXT,
  updated_by INTEGER REFERENCES users(user_id)
);

-- 3.10.1 Grades (grade_id PK, enrollment_id FK, score, letter grade, grade point, approved_by FK, updated_at)
-- 4.2 only counts approved grades in GPA (3.11.1), so a status column gates the calculation.
CREATE TABLE IF NOT EXISTS grades (
  grade_id      INTEGER PRIMARY KEY,
  enrollment_id INTEGER NOT NULL UNIQUE REFERENCES enrollments(enrollment_id) ON DELETE CASCADE,
  score         REAL    NOT NULL CHECK (score >= 0 AND score <= 100),  -- TC12 second line of defence
  letter_grade  TEXT,
  grade_point   REAL,
  status        TEXT    NOT NULL CHECK (status IN ('draft','approved','rescinded')) DEFAULT 'approved',
  approved_by   INTEGER REFERENCES users(user_id),
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grades_status ON grades(status);

-- EXTENSION (3.10.2 "controlled history of grade changes", FR13): correction trail.
CREATE TABLE IF NOT EXISTS grade_history (
  history_id    INTEGER PRIMARY KEY,
  enrollment_id INTEGER NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE CASCADE,
  old_score     REAL,
  new_score     REAL,
  old_letter    TEXT,
  new_letter    TEXT,
  reason        TEXT,
  changed_by    INTEGER REFERENCES users(user_id),
  changed_at    TEXT    NOT NULL
);

-- 3.10.1 Attendance Sessions (session_id PK, course_id FK, semester_id FK, session date, session label)
-- 'status' is the EXTENSION that implements 3.11.2's "define how ... cancelled sessions
-- will be handled": a cancelled session is removed from the denominator entirely.
CREATE TABLE IF NOT EXISTS attendance_sessions (
  session_id    INTEGER PRIMARY KEY,
  course_id     INTEGER NOT NULL REFERENCES courses(course_id) ON DELETE CASCADE,
  semester_id   INTEGER NOT NULL REFERENCES semesters(semester_id) ON DELETE CASCADE,
  session_date  TEXT,
  session_label TEXT    NOT NULL,
  status        TEXT    NOT NULL CHECK (status IN ('scheduled','cancelled')) DEFAULT 'scheduled',
  UNIQUE (course_id, semester_id, session_label)
);
CREATE INDEX IF NOT EXISTS idx_sessions_course ON attendance_sessions(course_id, semester_id);

-- 3.10.1 Attendance (attendance_id PK, session_id FK, student_id FK, status, recorded_by FK, recorded at)
-- The four statuses below are the 3.11.2 "define how excused absences and cancelled
-- sessions will be handled" requirement, made explicit and configurable.
CREATE TABLE IF NOT EXISTS attendance (
  attendance_id INTEGER PRIMARY KEY,
  session_id    INTEGER NOT NULL REFERENCES attendance_sessions(session_id) ON DELETE CASCADE,
  student_id    INTEGER NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  status        TEXT    NOT NULL CHECK (status IN ('present','absent','excused','cancelled')),
  note          TEXT,
  recorded_by   INTEGER REFERENCES users(user_id),
  recorded_at   TEXT    NOT NULL,
  UNIQUE (session_id, student_id)   -- TC13: no duplicate per student and session
);
CREATE INDEX IF NOT EXISTS idx_attendance_student ON attendance(student_id, session_id);

-- EXTENSION (3.8.2 adviser "only the students ... assigned to them", TC14): assignment scope.
CREATE TABLE IF NOT EXISTS student_advisers (
  student_id  INTEGER NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  adviser_id  INTEGER NOT NULL REFERENCES users(user_id)       ON DELETE CASCADE,
  assigned_at TEXT    NOT NULL,
  assigned_by INTEGER REFERENCES users(user_id),
  PRIMARY KEY (student_id, adviser_id)
);
CREATE INDEX IF NOT EXISTS idx_advisers_adviser ON student_advisers(adviser_id);

-- 3.10.1 Alert Rules (rule_id PK, rule type, threshold value, active, description)
CREATE TABLE IF NOT EXISTS alert_rules (
  rule_id         INTEGER PRIMARY KEY,
  rule_type       TEXT    NOT NULL CHECK (rule_type IN ('min_gpa','min_attendance','gpa_drop')),
  threshold_value REAL    NOT NULL CHECK (threshold_value >= 0),
  active          INTEGER NOT NULL DEFAULT 1,
  description     TEXT    NOT NULL
);

-- 3.10.1 Alerts (alert_id PK, student_id FK, rule_id FK, period, message, status, created_at, reviewed_by FK)
-- metric_value + threshold_snapshot are the EXTENSION that lets an alert state "what the
-- rule was, what the value was, what the threshold was and the period" as 3.11.4 requires,
-- and keeps the threshold that fired even after an administrator changes it.
-- course_id is the other EXTENSION: min_attendance is evaluated per course, so an alert can
-- name the course. The dedupe key in 3.11.4 therefore becomes (student, rule, period, course).
CREATE TABLE IF NOT EXISTS alerts (
  alert_id          INTEGER PRIMARY KEY,
  student_id        INTEGER NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  rule_id           INTEGER NOT NULL REFERENCES alert_rules(rule_id) ON DELETE CASCADE,
  course_id         INTEGER REFERENCES courses(course_id) ON DELETE CASCADE,
  period            TEXT    NOT NULL,     -- semester label the alert was raised for
  metric_value      REAL,
  threshold_snapshot REAL,
  message           TEXT    NOT NULL,
  severity          TEXT    NOT NULL CHECK (severity IN ('watch','critical')) DEFAULT 'watch',
  status            TEXT    NOT NULL CHECK (status IN ('active','reviewed','dismissed')) DEFAULT 'active',
  created_at        TEXT    NOT NULL,
  reviewed_by       INTEGER REFERENCES users(user_id),
  reviewed_at       TEXT
);
-- 3.11.4 / TC11: "If a rule is met and there is no existing alert for the same student and
-- period, an alert will be created" - enforced in the database, not just in application code.
CREATE UNIQUE INDEX IF NOT EXISTS uq_alerts_active_per_period
  ON alerts(student_id, rule_id, period, IFNULL(course_id, 0)) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);
CREATE INDEX IF NOT EXISTS idx_alerts_student ON alerts(student_id, period);

-- 3.10.1 Audit Logs (audit_id PK, user_id FK, action, entity type, entity_id, time, summary)
CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id     INTEGER PRIMARY KEY,
  user_id      INTEGER REFERENCES users(user_id) ON DELETE SET NULL,
  username     TEXT,            -- denormalised so the log survives account deletion
  action       TEXT    NOT NULL,
  entity_type  TEXT,
  entity_id    TEXT,
  summary      TEXT    NOT NULL,
  ip           TEXT,
  time         TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_logs(time);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);

-- EXTENSION: server-side session store (3.13 "sessions should be securely ended", 4.3.1).
CREATE TABLE IF NOT EXISTS sessions (
  session_id  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  created_at  TEXT    NOT NULL,
  expires_at  TEXT    NOT NULL,
  last_seen_at TEXT   NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
